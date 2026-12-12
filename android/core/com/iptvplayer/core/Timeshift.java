package com.iptvplayer.core;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.RandomAccessFile;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import javax.crypto.Cipher;
import javax.crypto.CipherInputStream;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Pause live TV. One connection to the provider records the channel (MPEG-TS, or HLS whose
 * segments are MPEG-TS, AES-128 included) into files on the device, keeping the last
 * minutes. The player reads from those files at its own pace, so it can pause, go back and
 * return to live. Offsets are counted from the start of the recording and always fall on
 * 188-byte packet boundaries.
 */
public final class Timeshift implements Runnable {
    public interface Listener {
        /** The recording cannot work for this stream (not MPEG-TS, or DRM). */
        void unsupported(String why);
    }

    private static final int CHUNK = 8 << 20; // one file per 8 MB
    private static final class Chunk {
        final long start;
        long len;
        final File file;
        RandomAccessFile raf;

        Chunk(long s, File f) {
            start = s;
            file = f;
        }
    }

    private final File dir;
    private final String url;
    private final String ua;
    private final Map<String, String> headers;
    private final long keepMs;
    private final long maxBytes;
    private final Listener listener;
    private final ArrayList<Chunk> chunks = new ArrayList<Chunk>();
    // (offset, wall time) about every half second, to find a moment in the recording
    private final ArrayList<long[]> marks = new ArrayList<long[]>();
    private long head; // bytes recorded since the start
    private long tail; // oldest byte still kept
    private volatile boolean closed;
    private volatile String failure;
    private final Thread thread;
    private final byte[] carry = new byte[188];
    private int carryLen;

    public Timeshift(File dir, String url, String ua, Map<String, String> headers, long keepMs, long maxBytes, Listener l) {
        this.dir = dir;
        this.url = url;
        this.ua = ua;
        this.headers = headers == null ? new HashMap<String, String>() : headers;
        this.keepMs = keepMs;
        this.maxBytes = Math.max(64L << 20, maxBytes);
        this.listener = l;
        dir.mkdirs();
        File[] old = dir.listFiles();
        if (old != null) for (File f : old) f.delete();
        thread = new Thread(this, "timeshift");
        thread.setDaemon(true);
        thread.start();
    }

    // ------------------------------------------------------------------ positions

    public synchronized long head() {
        return head;
    }

    public synchronized long tail() {
        return tail;
    }

    public String failure() {
        return failure;
    }

    /** Wall time (ms) at which the byte at offset was recorded, or -1. */
    public synchronized long timeAt(long offset) {
        if (marks.isEmpty()) return -1;
        int lo = 0, hi = marks.size() - 1;
        if (offset <= marks.get(0)[0]) return marks.get(0)[1];
        while (lo < hi) {
            int mid = (lo + hi + 1) >>> 1;
            if (marks.get(mid)[0] <= offset) lo = mid;
            else hi = mid - 1;
        }
        return marks.get(lo)[1];
    }

    /** Offset recorded at about wall time t (clamped to what is kept). */
    public synchronized long offsetAt(long t) {
        if (marks.isEmpty()) return head;
        int lo = 0, hi = marks.size() - 1;
        if (t <= marks.get(0)[1]) return Math.max(tail, marks.get(0)[0]);
        while (lo < hi) {
            int mid = (lo + hi + 1) >>> 1;
            if (marks.get(mid)[1] <= t) lo = mid;
            else hi = mid - 1;
        }
        return Math.max(tail, marks.get(lo)[0]);
    }

    /** How far back (ms) the recording reaches from now. */
    public synchronized long keptMs() {
        long t = timeAt(tail);
        return t < 0 ? 0 : System.currentTimeMillis() - t;
    }

    // ------------------------------------------------------------------ writing

    private synchronized void append(byte[] b, int off, int len) throws IOException {
        while (len > 0) {
            Chunk c = chunks.isEmpty() ? null : chunks.get(chunks.size() - 1);
            if (c == null || c.len >= CHUNK) {
                if (c != null && c.raf != null) {
                    c.raf.close();
                    c.raf = null;
                }
                c = new Chunk(head, new File(dir, "c" + head + ".ts"));
                c.raf = new RandomAccessFile(c.file, "rw");
                chunks.add(c);
            }
            int n = (int) Math.min(len, CHUNK - c.len);
            c.raf.seek(c.len);
            c.raf.write(b, off, n);
            c.len += n;
            head += n;
            off += n;
            len -= n;
        }
        long now = System.currentTimeMillis();
        if (marks.isEmpty() || now - marks.get(marks.size() - 1)[1] >= 500) marks.add(new long[]{head, now});
        trim(now);
        notifyAll();
    }

    /** Old recording goes: beyond the time kept, or beyond the storage allowed. */
    private void trim(long now) {
        while (chunks.size() > 1) {
            Chunk first = chunks.get(0);
            long end = first.start + first.len;
            long endTime = timeAt(end);
            boolean tooOld = endTime > 0 && now - endTime > keepMs;
            boolean tooBig = head - first.start > maxBytes;
            if (!tooOld && !tooBig) break;
            chunks.remove(0);
            try {
                if (first.raf != null) first.raf.close();
            } catch (IOException ignored) { }
            first.file.delete();
            tail = end;
            while (marks.size() > 1 && marks.get(1)[0] <= tail) marks.remove(0);
        }
    }

    /** Whole packets only: a connection that ends mid-packet must not shift the rest. */
    private void packets(byte[] b, int off, int len) throws IOException {
        int i = off, end = off + len;
        if (carryLen > 0) {
            int n = Math.min(188 - carryLen, len);
            System.arraycopy(b, off, carry, carryLen, n);
            carryLen += n;
            i += n;
            if (carryLen < 188) return;
            if (carry[0] == 0x47) append(carry, 0, 188);
            carryLen = 0;
        }
        // keep in step with the 0x47 sync byte
        while (i < end && b[i] != 0x47) i++;
        int whole = (end - i) / 188 * 188;
        int j = i;
        while (j < i + whole) {
            if (b[j] != 0x47) { // lost sync inside the data: find it again
                if (j > i) append(b, i, j - i);
                while (j < end && b[j] != 0x47) j++;
                i = j;
                whole = (end - i) / 188 * 188;
                continue;
            }
            j += 188;
        }
        if (j > i) append(b, i, j - i);
        carryLen = end - j;
        if (carryLen > 0) System.arraycopy(b, j, carry, 0, carryLen);
    }

    public void run() {
        int fails = 0;
        while (!closed) {
            try {
                carryLen = 0;
                boolean hls = isHls();
                if (hls) hlsLoop();
                else tsLoop();
                fails = 0;
            } catch (Unsupported u) {
                failure = u.getMessage();
                if (listener != null) listener.unsupported(failure);
                return;
            } catch (Throwable t) {
                fails++;
            }
            if (closed) return;
            // the provider dropped the connection: reconnect, a little slower each time
            sleep(Math.min(10000, 500L * fails));
        }
    }

    private static final class Unsupported extends IOException {
        Unsupported(String m) {
            super(m);
        }
    }

    private boolean isHls() {
        return url.toLowerCase(java.util.Locale.US).contains("m3u8");
    }

    private void tsLoop() throws IOException {
        Http.Resp r = Http.get(url, ua, 15000, 30000, headers);
        try {
            if (r.code >= 400) throw new IOException("HTTP " + r.code);
            String type = r.contentType == null ? "" : r.contentType.toLowerCase(java.util.Locale.US);
            if (type.contains("mpegurl")) throw new Unsupported("playlist");
            byte[] buf = new byte[64 * 1024];
            int n;
            boolean first = true;
            while (!closed && (n = r.body.read(buf)) > 0) {
                if (first && head == 0 && n > 0 && buf[0] != 0x47 && indexOf47(buf, n) < 0) throw new Unsupported("not MPEG-TS");
                first = false;
                packets(buf, 0, n);
            }
        } finally {
            r.close();
        }
    }

    private static int indexOf47(byte[] b, int n) {
        for (int i = 0; i + 376 < n; i++) if (b[i] == 0x47 && b[i + 188] == 0x47 && b[i + 376] == 0x47) return i;
        return -1;
    }

    // ------------------------------------------------------------------ HLS

    private String media; // the media playlist chosen
    private long lastSeq = -1;
    private final Map<String, byte[]> keys = new HashMap<String, byte[]>();

    private void hlsLoop() throws IOException {
        while (!closed) {
            String base = media != null ? media : url;
            Http.Resp r = Http.get(base, ua, 15000, 20000, headers);
            String text;
            String finalUrl;
            try {
                if (r.code >= 400) throw new IOException("HTTP " + r.code);
                text = r.text(4 << 20);
                finalUrl = r.finalUrl;
            } finally {
                r.close();
            }
            if (text.contains("#EXT-X-STREAM-INF")) {
                media = pickVariant(text, finalUrl);
                continue;
            }
            if (text.contains("#EXT-X-MAP")) throw new Unsupported("fMP4 segments");
            double target = 6;
            long seq = 0;
            List<String[]> segs = new ArrayList<String[]>(); // uri, seq, key uri, iv
            String keyUri = null, iv = null;
            boolean ended = text.contains("#EXT-X-ENDLIST");
            for (String raw : text.split("\r?\n")) {
                String l = raw.trim();
                if (l.startsWith("#EXT-X-TARGETDURATION:")) target = parseD(l.substring(22), 6);
                else if (l.startsWith("#EXT-X-MEDIA-SEQUENCE:")) seq = (long) parseD(l.substring(22), 0);
                else if (l.startsWith("#EXT-X-KEY:")) {
                    String method = attr(l, "METHOD");
                    if ("NONE".equals(method)) keyUri = null;
                    else if ("AES-128".equals(method)) {
                        keyUri = new URL(new URL(finalUrl), attr(l, "URI")).toString();
                        iv = attr(l, "IV");
                    } else throw new Unsupported("encrypted stream (" + method + ")");
                } else if (l.length() > 0 && !l.startsWith("#")) {
                    segs.add(new String[]{new URL(new URL(finalUrl), l).toString(), String.valueOf(seq), keyUri, iv});
                    seq++;
                }
            }
            if (segs.isEmpty()) throw new IOException("empty playlist");
            long firstSeq = Long.parseLong(segs.get(0)[1]);
            long lastInList = Long.parseLong(segs.get(segs.size() - 1)[1]);
            // start near the live edge, like players do; after a gap, from the oldest still listed
            if (lastSeq < 0) lastSeq = Math.max(firstSeq, lastInList - 3) - 1;
            else if (lastSeq < firstSeq - 1) lastSeq = firstSeq - 1;
            int got = 0;
            for (String[] s : segs) {
                if (closed) return;
                long sq = Long.parseLong(s[1]);
                if (sq <= lastSeq) continue;
                segment(s[0], sq, s[2], s[3]);
                lastSeq = sq;
                got++;
            }
            if (ended && got == 0) return; // a finished stream: nothing more will come
            sleep((long) (Math.max(1, got > 0 ? target / 2 : target / 3) * 1000));
        }
    }

    private void segment(String uri, long seq, String keyUri, String ivHex) throws IOException {
        Http.Resp r = Http.get(uri, ua, 15000, 30000, headers);
        try {
            if (r.code >= 400) return; // a missing segment is skipped, like players do
            InputStream in = r.body;
            if (keyUri != null) {
                byte[] key = keys.get(keyUri);
                if (key == null) {
                    Http.Resp k = Http.get(keyUri, ua, 15000, 20000, headers);
                    try {
                        ByteArrayOutputStream o = new ByteArrayOutputStream();
                        byte[] b = new byte[64];
                        int n;
                        while ((n = k.body.read(b)) > 0 && o.size() < 64) o.write(b, 0, n);
                        key = o.toByteArray();
                    } finally {
                        k.close();
                    }
                    if (key.length != 16) throw new IOException("bad key");
                    keys.put(keyUri, key);
                }
                byte[] iv = new byte[16];
                if (ivHex != null && ivHex.length() > 2) {
                    String h = ivHex.startsWith("0x") || ivHex.startsWith("0X") ? ivHex.substring(2) : ivHex;
                    while (h.length() < 32) h = "0" + h;
                    for (int i = 0; i < 16; i++) iv[i] = (byte) Integer.parseInt(h.substring(i * 2, i * 2 + 2), 16);
                } else {
                    for (int i = 0; i < 8; i++) iv[15 - i] = (byte) (seq >>> (8 * i));
                }
                try {
                    Cipher c = Cipher.getInstance("AES/CBC/PKCS5Padding");
                    c.init(Cipher.DECRYPT_MODE, new SecretKeySpec(key, "AES"), new IvParameterSpec(iv));
                    in = new CipherInputStream(in, c);
                } catch (Exception e) {
                    throw new IOException("decrypt", e);
                }
            }
            byte[] buf = new byte[64 * 1024];
            int n;
            boolean first = true;
            while (!closed && (n = in.read(buf)) > 0) {
                if (first && head == 0 && indexOf47(buf, n) < 0 && n >= 564) throw new Unsupported("segments are not MPEG-TS");
                first = false;
                packets(buf, 0, n);
            }
        } finally {
            r.close();
        }
    }

    private static String pickVariant(String text, String base) throws IOException {
        String best = null;
        long bestBw = -1;
        String[] lines = text.split("\r?\n");
        for (int i = 0; i < lines.length; i++) {
            if (!lines[i].startsWith("#EXT-X-STREAM-INF")) continue;
            long bw = (long) parseD(attr(lines[i], "BANDWIDTH"), 0);
            for (int j = i + 1; j < lines.length; j++) {
                String u = lines[j].trim();
                if (u.length() == 0 || u.startsWith("#")) continue;
                if (bw > bestBw) {
                    bestBw = bw;
                    best = new URL(new URL(base), u).toString();
                }
                break;
            }
        }
        if (best == null) throw new IOException("no variant");
        return best;
    }

    static String attr(String line, String name) {
        int i = line.indexOf(name + "=");
        if (i < 0) return null;
        i += name.length() + 1;
        if (i < line.length() && line.charAt(i) == '"') {
            int e = line.indexOf('"', i + 1);
            return e > i ? line.substring(i + 1, e) : null;
        }
        int e = line.indexOf(',', i);
        return (e < 0 ? line.substring(i) : line.substring(i, e)).trim();
    }

    private static double parseD(String s, double def) {
        try {
            return Double.parseDouble(s.trim());
        } catch (Exception e) {
            return def;
        }
    }

    private void sleep(long ms) {
        synchronized (this) {
            if (closed) return;
            try {
                wait(ms);
            } catch (InterruptedException ignored) { }
        }
    }

    // ------------------------------------------------------------------ reading

    /**
     * Where a player should start near offset: on a packet boundary, at a PAT packet when one
     * is close, so it finds the programme quickly.
     */
    public long startNear(long offset) {
        long o;
        synchronized (this) {
            o = Math.max(tail, Math.min(offset, head));
        }
        o -= o % 188;
        byte[] pkt = new byte[188];
        for (int i = 0; i < 6000; i++) { // up to ~1 MB ahead
            long p = o + i * 188L;
            synchronized (this) {
                if (p + 188 > head) break;
            }
            if (!readAt(p, pkt, 188)) break;
            if (pkt[0] == 0x47 && (pkt[1] & 0x40) != 0 && (((pkt[1] & 0x1f) << 8) | (pkt[2] & 0xff)) == 0) return p;
        }
        return o;
    }

    private boolean readAt(long offset, byte[] b, int len) {
        synchronized (this) {
            for (Chunk c : chunks) {
                if (offset >= c.start && offset + len <= c.start + c.len) {
                    try {
                        RandomAccessFile f = new RandomAccessFile(c.file, "r");
                        try {
                            f.seek(offset - c.start);
                            f.readFully(b, 0, len);
                        } finally {
                            f.close();
                        }
                        return true;
                    } catch (IOException e) {
                        return false;
                    }
                }
            }
        }
        return false;
    }

    /** Reads from offset onwards, waiting at the live edge; jumps forward if overtaken. */
    public InputStream open(final long from) {
        return new InputStream() {
            long pos = from - from % 188;
            RandomAccessFile f;
            Chunk cur;

            @Override
            public int read() throws IOException {
                byte[] one = new byte[1];
                return read(one, 0, 1) < 0 ? -1 : one[0] & 0xff;
            }

            @Override
            public int read(byte[] b, int off, int len) throws IOException {
                Chunk c;
                synchronized (Timeshift.this) {
                    while (!closed && pos >= head) {
                        try {
                            Timeshift.this.wait(1000);
                        } catch (InterruptedException e) {
                            throw new IOException("interrupted");
                        }
                    }
                    if (closed) return -1;
                    if (pos < tail) pos = tail; // paused longer than what is kept
                    c = null;
                    for (Chunk k : chunks) if (pos >= k.start && pos < k.start + k.len) c = k;
                    if (c == null) return -1;
                    len = (int) Math.min(len, c.start + c.len - pos);
                }
                if (c != cur) {
                    if (f != null) f.close();
                    f = new RandomAccessFile(c.file, "r");
                    cur = c;
                }
                f.seek(pos - c.start);
                int n = f.read(b, off, len);
                if (n > 0) pos += n;
                return n;
            }

            @Override
            public void close() throws IOException {
                if (f != null) f.close();
                f = null;
            }
        };
    }

    public void close() {
        closed = true;
        synchronized (this) {
            notifyAll();
            for (Chunk c : chunks) {
                try {
                    if (c.raf != null) c.raf.close();
                } catch (IOException ignored) { }
                c.file.delete();
            }
            chunks.clear();
        }
        thread.interrupt();
    }
}
