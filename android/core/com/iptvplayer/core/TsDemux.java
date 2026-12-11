package com.iptvplayer.core;

/**
 * Finds the first audio track in an MPEG-TS byte stream (any chunking, across HLS segment
 * boundaries) and hands out its frames with timestamps. Pure Java, so it can be tested on a PC.
 */
public final class TsDemux {
    public static final int NONE = 0, AAC = 1, MPEG = 2, AC3 = 3, EAC3 = 4;

    public interface Listener {
        /** The audio format is known. For AAC, asc is the AudioSpecificConfig. */
        void format(int codec, int sampleRate, int channels, byte[] asc);
        /** One frame: raw AAC (ADTS header removed), or a whole MPEG audio / AC-3 frame. */
        void frame(byte[] data, int off, int len, long ptsUs);
    }

    private final Listener out;
    private final byte[] pkt = new byte[188];
    private int pktLen = 0;
    private int pmtPid = -1;
    private int audioPid = -1;
    private int codec = NONE;
    private byte[] pes = new byte[64 * 1024];
    private int pesLen = 0;
    private boolean pesOpen = false;
    // AAC: ADTS frames can cross PES boundaries
    private byte[] adts = new byte[16 * 1024];
    private int adtsLen = 0;
    private long adtsPts = -1;
    private int lastRate = 48000;

    public TsDemux(Listener l) {
        out = l;
    }

    public int codec() {
        return codec;
    }

    public void reset() {
        pktLen = 0;
        pesLen = 0;
        pesOpen = false;
        adtsLen = 0;
    }

    public void feed(byte[] b, int off, int len) {
        int end = off + len;
        int i = off;
        while (i < end) {
            if (pktLen == 0) {
                // resynchronise on the 0x47 sync byte
                while (i < end && b[i] != 0x47) i++;
                if (i >= end) return;
            }
            int n = Math.min(188 - pktLen, end - i);
            System.arraycopy(b, i, pkt, pktLen, n);
            pktLen += n;
            i += n;
            if (pktLen == 188) {
                packet();
                pktLen = 0;
            }
        }
    }

    private void packet() {
        if (pkt[0] != 0x47) return;
        boolean pusi = (pkt[1] & 0x40) != 0;
        int pid = ((pkt[1] & 0x1f) << 8) | (pkt[2] & 0xff);
        int afc = (pkt[3] >> 4) & 3;
        int p = 4;
        if (afc == 2 || afc == 0) return; // no payload
        if (afc == 3) p += 1 + (pkt[4] & 0xff);
        if (p >= 188) return;
        if (pid == 0) {
            if (pusi) psi(p, true);
        } else if (pid == pmtPid) {
            if (pusi) psi(p, false);
        } else if (pid == audioPid) {
            if (pusi) {
                flushPes();
                pesOpen = true;
                pesLen = 0;
            }
            if (!pesOpen) return;
            int n = 188 - p;
            if (pesLen + n > pes.length) {
                if (pes.length >= 1 << 20) { // broken stream: start over
                    pesOpen = false;
                    return;
                }
                byte[] g = new byte[pes.length * 2];
                System.arraycopy(pes, 0, g, 0, pesLen);
                pes = g;
            }
            System.arraycopy(pkt, p, pes, pesLen, n);
            pesLen += n;
        }
    }

    /** PAT or PMT, when it starts in this packet (tables longer than a packet are rare). */
    private void psi(int p, boolean pat) {
        p += 1 + (pkt[p] & 0xff); // pointer field
        if (p + 8 > 188) return;
        int secLen = ((pkt[p + 1] & 0x0f) << 8) | (pkt[p + 2] & 0xff);
        int end = Math.min(188, p + 3 + secLen - 4); // minus CRC
        if (pat) {
            for (int q = p + 8; q + 4 <= end; q += 4) {
                int prog = ((pkt[q] & 0xff) << 8) | (pkt[q + 1] & 0xff);
                int pmid = ((pkt[q + 2] & 0x1f) << 8) | (pkt[q + 3] & 0xff);
                if (prog != 0) {
                    pmtPid = pmid;
                    return;
                }
            }
            return;
        }
        if (p + 12 > 188) return;
        int infoLen = ((pkt[p + 10] & 0x0f) << 8) | (pkt[p + 11] & 0xff);
        int q = p + 12 + infoLen;
        int found = -1, fc = NONE;
        while (q + 5 <= end) {
            int type = pkt[q] & 0xff;
            int epid = ((pkt[q + 1] & 0x1f) << 8) | (pkt[q + 2] & 0xff);
            int esLen = ((pkt[q + 3] & 0x0f) << 8) | (pkt[q + 4] & 0xff);
            int c = NONE;
            if (type == 0x0f) c = AAC;
            else if (type == 0x03 || type == 0x04) c = MPEG;
            else if (type == 0x81) c = AC3;
            else if (type == 0x87) c = EAC3;
            else if (type == 0x06) {
                // private data: look for AC-3 / E-AC-3 descriptors (DVB)
                for (int d = q + 5; d + 2 <= Math.min(end, q + 5 + esLen); d += 2 + (pkt[d + 1] & 0xff)) {
                    int tag = pkt[d] & 0xff;
                    if (tag == 0x6a) c = AC3;
                    else if (tag == 0x7a) c = EAC3;
                }
            }
            // prefer AAC (decodes everywhere), else the first audio track
            if (c != NONE && (found < 0 || (c == AAC && fc != AAC))) {
                found = epid;
                fc = c;
            }
            q += 5 + esLen;
        }
        if (found >= 0 && found != audioPid) {
            audioPid = found;
            codec = fc;
            pesOpen = false;
            adtsLen = 0;
            fmtKey = -1;
        }
    }

    private void flushPes() {
        if (!pesOpen || pesLen < 9) return;
        pesOpen = false;
        if (pes[0] != 0 || pes[1] != 0 || pes[2] != 1) return;
        int hdr = 9 + (pes[8] & 0xff);
        if (hdr > pesLen) return;
        long pts = -1;
        if ((pes[7] & 0x80) != 0) {
            pts = (((long) (pes[9] & 0x0e)) << 29) | ((pes[10] & 0xffL) << 22) | ((pes[11] & 0xfeL) << 14) | ((pes[12] & 0xffL) << 7) | ((pes[13] & 0xfeL) >> 1);
            pts = pts * 1000 / 90; // 90 kHz -> microseconds
        }
        frames(pes, hdr, pesLen - hdr, pts);
    }

    private static final int[] RATES = {96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350};
    private static final int[][] MPEG_KBPS = {
            {0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448}, // v1 layer 1
            {0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384},    // v1 layer 2
            {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320},     // v1 layer 3
            {0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256},    // v2 layer 1
            {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160}};        // v2 layers 2, 3
    private static final int[][] MPEG_RATES = {{11025, 12000, 8000}, {0, 0, 0}, {22050, 24000, 16000}, {44100, 48000, 32000}};
    private static final int[] AC3_KBPS = {32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 448, 512, 576, 640};
    private static final int[] AC3_RATES = {48000, 44100, 32000};
    private static final int[] AC3_CH = {2, 1, 2, 3, 3, 4, 4, 5};

    /** Mime type for Android's MediaCodec. */
    public static String mime(int codec, int layer) {
        switch (codec) {
            case AAC: return "audio/mp4a-latm";
            case MPEG: return layer == 2 ? "audio/mpeg-L2" : layer == 1 ? "audio/mpeg-L1" : "audio/mpeg";
            case AC3: return "audio/ac3";
            case EAC3: return "audio/eac3";
            default: return "";
        }
    }

    public static String name(int codec) {
        switch (codec) {
            case AAC: return "AAC";
            case MPEG: return "MPEG audio";
            case AC3: return "Dolby Digital (AC-3)";
            case EAC3: return "Dolby Digital Plus (E-AC-3)";
            default: return "unknown";
        }
    }

    private int fmtKey = -1;

    private void announce(int key, int rate, int ch, byte[] asc) {
        if (key == fmtKey) return;
        fmtKey = key;
        if (rate > 0) lastRate = rate;
        out.format(codec, rate, ch, asc);
    }

    /** Last MPEG audio layer seen (1, 2 or 3). */
    public int layer = 3;

    /**
     * Splits the elementary stream into single frames. Frames can cross PES boundaries,
     * so the unfinished tail waits for the next PES.
     */
    private void frames(byte[] b, int off, int len, long pts) {
        if (adtsLen + len > adts.length) {
            if (adtsLen + len > 1 << 20) adtsLen = 0; // garbage: start over
            byte[] g = new byte[Math.max(adts.length * 2, adtsLen + len)];
            System.arraycopy(adts, 0, g, 0, adtsLen);
            adts = g;
        }
        System.arraycopy(b, off, adts, adtsLen, len);
        if (adtsLen == 0) adtsPts = pts;
        adtsLen += len;
        int i = 0;
        long samples = 0; // samples emitted since adtsPts
        while (i + 8 <= adtsLen) {
            int b0 = adts[i] & 0xff, b1 = adts[i + 1] & 0xff, b2 = adts[i + 2] & 0xff, b3 = adts[i + 3] & 0xff;
            int start, size, rate, spf;
            if (codec == AAC) {
                if (b0 != 0xff || (b1 & 0xf6) != 0xf0) { i++; continue; }
                int profile = (b2 >> 6) & 3, sfi = (b2 >> 2) & 0xf, ch = ((b2 & 1) << 2) | ((b3 >> 6) & 3);
                size = ((b3 & 3) << 11) | ((adts[i + 4] & 0xff) << 3) | ((adts[i + 5] >> 5) & 7);
                int hl = (b1 & 1) == 1 ? 7 : 9;
                if (size < hl || sfi >= RATES.length) { i++; continue; }
                if (i + size > adtsLen) break;
                int aot = profile + 1;
                byte[] asc = {(byte) ((aot << 3) | (sfi >> 1)), (byte) (((sfi & 1) << 7) | (ch << 3))};
                announce((profile << 8) | (sfi << 4) | ch, RATES[sfi], ch == 0 ? 2 : ch, asc);
                start = i + hl;
                rate = RATES[sfi];
                spf = 1024;
                out.frame(adts, start, size - hl, frameTime(samples, rate));
                samples += spf;
                i += size;
                continue;
            } else if (codec == MPEG) {
                if (b0 != 0xff || (b1 & 0xe0) != 0xe0) { i++; continue; }
                int ver = (b1 >> 3) & 3, lay = (b1 >> 1) & 3, bri = b2 >> 4, sri = (b2 >> 2) & 3, pad = (b2 >> 1) & 1;
                if (ver == 1 || lay == 0 || bri == 0 || bri == 15 || sri == 3) { i++; continue; }
                int L = 4 - lay; // 1, 2 or 3
                int kbps = MPEG_KBPS[ver == 3 ? L - 1 : (L == 1 ? 3 : 4)][bri];
                rate = MPEG_RATES[ver][sri];
                if (L == 1) { size = (12 * kbps * 1000 / rate + pad) * 4; spf = 384; }
                else if (L == 2 || ver == 3) { size = 144 * kbps * 1000 / rate + pad; spf = 1152; }
                else { size = 72 * kbps * 1000 / rate + pad; spf = 576; }
                if (size < 8) { i++; continue; }
                if (i + size > adtsLen) break;
                layer = L;
                announce((ver << 8) | (L << 4) | sri, rate, (b3 >> 6) == 3 ? 1 : 2, null);
                out.frame(adts, i, size, frameTime(samples, rate));
                samples += spf;
                i += size;
                continue;
            } else if (codec == AC3 || codec == EAC3) {
                if (b0 != 0x0b || b1 != 0x77) { i++; continue; }
                int bsid = (adts[i + 5] & 0xff) >> 3;
                if (bsid <= 10) {
                    int fscod = (adts[i + 4] & 0xff) >> 6, fsc = adts[i + 4] & 0x3f;
                    if (fscod == 3 || fsc >= 38) { i++; continue; }
                    int kbps = AC3_KBPS[fsc >> 1];
                    rate = AC3_RATES[fscod];
                    size = fscod == 0 ? kbps * 4 : fscod == 2 ? kbps * 6 : 2 * (kbps * 1536 * 1000 / (44100 * 16) + (fsc & 1));
                    spf = 1536;
                    int acmod = (adts[i + 6] & 0xff) >> 5;
                    announce(0x1000 | (fscod << 4) | acmod, rate, AC3_CH[acmod], null);
                } else {
                    size = ((((b2 & 7) << 8) | b3) + 1) * 2;
                    int fscod = (adts[i + 4] & 0xff) >> 6;
                    int blocks = (adts[i + 4] >> 4) & 3;
                    if (fscod == 3) {
                        int fscod2 = blocks;
                        if (fscod2 == 3) { i++; continue; }
                        rate = AC3_RATES[fscod2] / 2;
                        blocks = 3;
                    } else rate = AC3_RATES[fscod];
                    spf = new int[]{1, 2, 3, 6}[blocks] * 256;
                    int acmod = ((adts[i + 4] & 0xff) >> 1) & 7;
                    announce(0x2000 | (fscod << 4) | acmod, rate, AC3_CH[acmod], null);
                }
                if (size < 8) { i++; continue; }
                if (i + size > adtsLen) break;
                out.frame(adts, i, size, frameTime(samples, rate));
                samples += spf;
                i += size;
                continue;
            } else {
                i = adtsLen;
                break;
            }
        }
        // keep the unfinished tail
        System.arraycopy(adts, i, adts, 0, adtsLen - i);
        adtsLen -= i;
        if (adtsLen > 0) adtsPts = adtsPts >= 0 ? adtsPts + samples * 1000000L / Math.max(1, lastRate) : pts;
    }

    private long frameTime(long samples, int rate) {
        return adtsPts < 0 ? -1 : adtsPts + samples * 1000000L / Math.max(1, rate);
    }
}
