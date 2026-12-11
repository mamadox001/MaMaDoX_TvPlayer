package com.iptvplayer.tv;

import android.media.MediaCodec;
import android.media.MediaFormat;
import android.os.SystemClock;
import android.util.Base64;
import android.util.Log;

import com.iptvplayer.core.AudioSync;
import com.iptvplayer.core.Pcm16k;
import com.iptvplayer.core.TapProxy;
import com.iptvplayer.core.TsDemux;

import org.json.JSONObject;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.ShortBuffer;
import java.util.List;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;

/**
 * The sound side of AI subtitles for one stream. The relay hands over a copy of the stream;
 * the audio track is cut out, decoded with the device's own decoder, turned into 16 kHz mono
 * 16-bit chunks of 100 ms and given to the page just ahead of the moment the player shows
 * them. Decoding only runs while subtitles are on and the player screen is open.
 */
final class AiAudio implements TapProxy.Tee, TsDemux.Listener, Pcm16k.Sink {
    private static final class Frame {
        final byte[] data;
        final long mediaUs;
        final int epoch;

        Frame(byte[] d, long m, int e) {
            data = d;
            mediaUs = m;
            epoch = e;
        }
    }

    private final MainActivity act;
    private final int session;
    private final TsDemux demux = new TsDemux(this);
    private final AudioSync sync = new AudioSync();
    private final Pcm16k resampler = new Pcm16k(this);
    private final LinkedBlockingQueue<Frame> frames = new LinkedBlockingQueue<Frame>(600);
    private volatile boolean capture;
    private volatile long leadUs = 1500000;
    private volatile boolean closed;
    private volatile int epoch;
    private volatile int decodingEpoch = -1;
    private Thread worker;

    // stream format, as the demuxer found it
    private volatile int codec = TsDemux.NONE, rate, channels, fmtGen;
    private volatile byte[] asc;
    private String reported = "";

    // how much of the stream the player has shown
    private final Object clock = new Object();
    private long accUs;
    private long runningSince = -1;

    AiAudio(MainActivity a, int session) {
        act = a;
        this.session = session;
    }

    // ------------------------------------------------------------ control (UI thread)

    synchronized void capture(boolean on, int leadMs) {
        leadUs = Math.max(-5000, Math.min(8000, leadMs)) * 1000L; // negative: later than the picture
        if (closed || on == capture) return;
        capture = on;
        if (on) {
            // a worker that is just stopping must be gone before the next one starts
            if (worker != null && worker.isAlive()) {
                try { worker.join(600); } catch (InterruptedException ignored) { }
            }
            worker = new Thread(new Runnable() {
                public void run() {
                    work();
                }
            }, "ai-audio");
            worker.setDaemon(true);
            worker.start();
        } else {
            frames.clear();
            sync.clear();
        }
    }

    /** The player (re)connected: it starts again from what arrives next. */
    synchronized void restart() {
        epoch++;
        frames.clear();
        sync.restart(playedUs());
    }

    void running(boolean on) {
        synchronized (clock) {
            long now = SystemClock.elapsedRealtime();
            if (on && runningSince < 0) runningSince = now;
            else if (!on && runningSince >= 0) {
                accUs += (now - runningSince) * 1000L;
                runningSince = -1;
            }
        }
    }

    long playedUs() {
        synchronized (clock) {
            return accUs + (runningSince >= 0 ? (SystemClock.elapsedRealtime() - runningSince) * 1000L : 0);
        }
    }

    void close() {
        closed = true;
        capture = false;
        frames.clear();
    }

    // ------------------------------------------------------------ stream (relay threads)

    @Override
    public void data(byte[] b, int off, int len) {
        if (closed) return;
        synchronized (demux) {
            demux.feed(b, off, len);
        }
    }

    @Override
    public void format(int c, int sampleRate, int ch, byte[] config) {
        codec = c;
        rate = sampleRate;
        channels = ch;
        asc = config;
        fmtGen++;
    }

    @Override
    public void frame(byte[] b, int off, int len, long ptsUs) {
        // the time map runs even while decoding is off, so a later start is still in step
        long media = sync.media(ptsUs, 1024L * 1000000L / Math.max(8000, rate));
        if (!capture) return;
        byte[] copy = new byte[len];
        System.arraycopy(b, off, copy, 0, len);
        frames.offer(new Frame(copy, media, epoch)); // full queue: the decoder is too slow, drop
    }

    // ------------------------------------------------------------ decoding (worker thread)

    private MediaCodec mc;
    private int mcGen = -1;
    private int outRate, outCh;
    private Frame pending;
    private final MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
    private short[] pcm = new short[8192];

    private void work() {
        try {
            while (capture && !closed) {
                if (codec != TsDemux.NONE && mcGen != fmtGen) configure();
                if (pending == null) pending = frames.poll(20, TimeUnit.MILLISECONDS);
                if (pending != null && pending.epoch != epoch) pending = null; // from before a reconnect
                if (pending != null && pending.epoch != decodingEpoch) {
                    // new connection: forget the decoder's state and the resampler's tail
                    if (mc != null) try { mc.flush(); } catch (Throwable ignored) { }
                    resampler.reset();
                    decodingEpoch = pending.epoch;
                }
                if (pending != null && mc != null) {
                    int idx = mc.dequeueInputBuffer(5000);
                    if (idx >= 0) {
                        ByteBuffer in = mc.getInputBuffer(idx);
                        in.clear();
                        int n = Math.min(in.remaining(), pending.data.length);
                        in.put(pending.data, 0, n);
                        mc.queueInputBuffer(idx, 0, n, pending.mediaUs, 0);
                        pending = null;
                    }
                } else if (pending != null) {
                    pending = null; // no decoder for this sound format
                }
                if (mc != null) drain();
                release();
            }
        } catch (InterruptedException ignored) {
        } catch (Throwable t) {
            Log.w(MainActivity.TAG, "ai audio", t);
            report("error", TsDemux.name(codec));
        } finally {
            stopCodec();
            frames.clear();
            pending = null;
            sync.clear();
        }
    }

    private void configure() {
        stopCodec();
        mcGen = fmtGen;
        int c = codec;
        String[] mimes = c == TsDemux.MPEG && demux.layer == 2 ? new String[]{"audio/mpeg-L2", "audio/mpeg"} : new String[]{TsDemux.mime(c, demux.layer)};
        for (String mime : mimes) {
            try {
                MediaFormat f = MediaFormat.createAudioFormat(mime, rate > 0 ? rate : 48000, channels > 0 ? channels : 2);
                if (c == TsDemux.AAC && asc != null) {
                    f.setByteBuffer("csd-0", ByteBuffer.wrap(asc));
                    f.setInteger(MediaFormat.KEY_IS_ADTS, 0);
                }
                MediaCodec m = MediaCodec.createDecoderByType(mime);
                m.configure(f, null, null, 0);
                m.start();
                mc = m;
                outRate = rate;
                outCh = channels;
                report("ok", TsDemux.name(c));
                return;
            } catch (Throwable t) {
                Log.w(MainActivity.TAG, "no decoder for " + mime + ": " + t);
            }
        }
        report("unsupported", TsDemux.name(c));
    }

    private void drain() {
        while (true) {
            int idx = mc.dequeueOutputBuffer(info, 0);
            if (idx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                MediaFormat f = mc.getOutputFormat();
                if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) outRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) outCh = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                continue;
            }
            if (idx < 0) return; // nothing ready (or the old output buffers changed)
            try {
                if (info.size > 0 && outCh > 0 && outRate > 0) {
                    ByteBuffer ob = mc.getOutputBuffer(idx);
                    ob.position(info.offset);
                    ob.limit(info.offset + info.size);
                    ShortBuffer sb = ob.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer();
                    int n = sb.remaining();
                    if (pcm.length < n) pcm = new short[n];
                    sb.get(pcm, 0, n);
                    resampler.push(pcm, n / outCh, outCh, outRate, info.presentationTimeUs);
                }
            } finally {
                mc.releaseOutputBuffer(idx, false);
            }
        }
    }

    @Override
    public void chunk(byte[] pcm16, long mediaUs, float rms) {
        if (decodingEpoch != epoch) return; // left over from before a reconnect
        sync.add(pcm16, mediaUs, rms);
    }

    /** Hands the page every chunk that playback (plus the lead) has reached. */
    private void release() {
        List<AudioSync.Chunk> due = sync.due(playedUs(), leadUs);
        if (due == null) return;
        for (AudioSync.Chunk c : due) {
            try {
                JSONObject o = new JSONObject();
                o.put("t", "ai");
                o.put("ev", "pcm");
                o.put("session", session);
                o.put("d", Base64.encodeToString(c.pcm, Base64.NO_WRAP));
                o.put("rms", (double) c.rms);
                act.emit(o);
            } catch (Exception ignored) { }
        }
    }

    private void stopCodec() {
        if (mc == null) return;
        try { mc.stop(); } catch (Throwable ignored) { }
        try { mc.release(); } catch (Throwable ignored) { }
        mc = null;
    }

    private void report(String state, String name) {
        String key = state + name;
        if (key.equals(reported)) return;
        reported = key;
        try {
            JSONObject o = new JSONObject();
            o.put("t", "ai");
            o.put("ev", "format");
            o.put("session", session);
            o.put("state", state);
            o.put("codec", name);
            act.emit(o);
        } catch (Exception ignored) { }
    }
}
