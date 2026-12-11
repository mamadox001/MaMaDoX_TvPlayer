package com.iptvplayer.core;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;

/**
 * Keeps AI subtitles in step with the picture. The relay sees the stream's sound before the
 * player shows it (the player keeps a few seconds in its buffer), so 100 ms chunks wait here
 * until playback is about to reach them, plus a small lead that covers the translation time.
 *
 * Times: "media time" counts from the start of this stream as the player will play it;
 * "played" is how much of it the player has shown so far.
 */
public final class AudioSync {
    public static final class Chunk {
        public final byte[] pcm;
        public final long mediaUs;
        public final float rms;

        Chunk(byte[] p, long m, float r) {
            pcm = p;
            mediaUs = m;
            rms = r;
        }
    }

    private static final long WRAP_US = (1L << 33) * 1000 / 90; // the 33-bit 90 kHz clock wraps after ~26.5 hours
    private static final long MAX_QUEUE_US = 30000000L;

    private long anchorPts = -1, anchorMedia = 0, lastMedia = -1;
    private boolean reanchor = true;
    private long reanchorMedia = 0;
    private final ArrayDeque<Chunk> queue = new ArrayDeque<Chunk>();

    /** Media time of a frame from its PTS; handles clock wraps and jumps in the stream. */
    public synchronized long media(long ptsUs, long frameUs) {
        if (ptsUs < 0) {
            lastMedia = lastMedia < 0 ? 0 : lastMedia + frameUs;
            return lastMedia;
        }
        if (reanchor || anchorPts < 0) {
            anchorPts = ptsUs;
            anchorMedia = reanchor ? reanchorMedia : 0;
            reanchor = false;
        }
        long d = ptsUs - anchorPts;
        if (d < -WRAP_US / 2) d += WRAP_US;
        else if (d > WRAP_US / 2) d -= WRAP_US;
        long m = anchorMedia + d;
        if (lastMedia >= 0 && (m < lastMedia - 1000000L || m > lastMedia + 10000000L)) {
            // the channel jumped (new programme, server switch): continue from where we were
            anchorPts = ptsUs;
            anchorMedia = lastMedia + frameUs;
            m = anchorMedia;
        }
        lastMedia = m;
        return m;
    }

    /** The player opened the stream again: what is queued will never be played. */
    public synchronized void restart(long playedUs) {
        queue.clear();
        reanchor = true;
        reanchorMedia = playedUs;
        lastMedia = -1;
    }

    public synchronized void clear() {
        queue.clear();
    }

    public synchronized void add(byte[] pcm, long mediaUs, float rms) {
        queue.addLast(new Chunk(pcm, mediaUs, rms));
        // a stuck clock (long pause) must not hold sound forever
        while (queue.size() > 1 && queue.peekLast().mediaUs - queue.peekFirst().mediaUs > MAX_QUEUE_US) queue.removeFirst();
    }

    /** Chunks that are due: playback (plus the lead) has reached them. */
    public synchronized List<Chunk> due(long playedUs, long leadUs) {
        List<Chunk> out = null;
        while (!queue.isEmpty() && queue.peekFirst().mediaUs <= playedUs + leadUs) {
            if (out == null) out = new ArrayList<Chunk>();
            out.add(queue.removeFirst());
        }
        return out;
    }

    public synchronized int queued() {
        return queue.size();
    }
}
