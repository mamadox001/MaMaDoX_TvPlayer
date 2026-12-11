package com.iptvplayer.core;

/**
 * Turns decoded 16-bit PCM (any rate, any number of channels) into 16 kHz mono 16-bit
 * little-endian chunks of 100 ms (1,600 samples, 3,200 bytes), with a low-pass filter so
 * speech stays clean. Same filter as the desktop app's audio worklet.
 */
public final class Pcm16k {
    public interface Sink {
        void chunk(byte[] pcm, long ptsUs, float rms);
    }

    private static final int TAPS = 64;
    private final Sink sink;
    private int rate = 0;
    private double ratio;
    private float[] h = new float[TAPS];
    private float[] hist = new float[16384];
    private int len = 0;
    private double pos = 0;
    private long histPtsUs = -1; // time of hist[0]
    private final byte[] out = new byte[3200];
    private int n = 0;
    private double sq = 0;
    private long chunkPts = -1;

    public Pcm16k(Sink s) {
        sink = s;
    }

    private void setRate(int r) {
        rate = r;
        ratio = r / 16000.0;
        double fc = 7200.0 / r, sum = 0;
        for (int i = 0; i < TAPS; i++) {
            double x = i - (TAPS - 1) / 2.0;
            double sinc = x == 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
            double w = 0.42 - 0.5 * Math.cos(2 * Math.PI * i / (TAPS - 1)) + 0.08 * Math.cos(4 * Math.PI * i / (TAPS - 1));
            h[i] = (float) (sinc * w);
            sum += h[i];
        }
        for (int i = 0; i < TAPS; i++) h[i] /= sum;
        len = 0;
        pos = 0;
        n = 0;
        sq = 0;
        histPtsUs = -1;
    }

    /** Forget everything (the stream restarted); the next push starts fresh. */
    public void reset() {
        rate = 0;
    }

    /** Interleaved 16-bit samples as they come out of the decoder. */
    public void push(short[] s, int frames, int channels, int sampleRate, long ptsUs) {
        if (sampleRate <= 0 || channels <= 0 || frames <= 0) return;
        if (sampleRate != rate) setRate(sampleRate);
        if (len + frames > hist.length) {
            int keep = TAPS + (int) Math.ceil(ratio) + 1;
            int start = Math.max(0, (int) Math.floor(pos) - keep);
            System.arraycopy(hist, start, hist, 0, len - start);
            len -= start;
            pos -= start;
            if (histPtsUs >= 0) histPtsUs += start * 1000000L / rate;
            if (len + frames > hist.length) {
                float[] g = new float[(len + frames) * 2];
                System.arraycopy(hist, 0, g, 0, len);
                hist = g;
            }
        }
        if (histPtsUs < 0 && ptsUs >= 0) histPtsUs = ptsUs - (long) len * 1000000L / rate;
        for (int f = 0; f < frames; f++) {
            int acc = 0;
            for (int c = 0; c < channels; c++) acc += s[f * channels + c];
            hist[len++] = acc / (32768f * channels);
        }
        int half = TAPS / 2;
        while (pos + half < len) {
            int base = (int) Math.floor(pos) - half + 1;
            float a = 0;
            for (int k = 0; k < TAPS; k++) {
                int j = base + k;
                if (j >= 0) a += hist[j] * h[k];
            }
            if (a > 1) a = 1;
            else if (a < -1) a = -1;
            if (n == 0) chunkPts = histPtsUs < 0 ? -1 : histPtsUs + (long) (pos * 1000000L / rate);
            sq += a * a;
            int v = (int) (a < 0 ? a * 32768 : a * 32767);
            out[n * 2] = (byte) v;
            out[n * 2 + 1] = (byte) (v >> 8);
            if (++n == 1600) {
                sink.chunk(out.clone(), chunkPts, (float) Math.sqrt(sq / 1600));
                n = 0;
                sq = 0;
            }
            pos += ratio;
        }
    }
}
