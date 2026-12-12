package com.iptvplayer.core;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * A relay on 127.0.0.1 between the video player and the provider, used only while AI
 * subtitles are on. The player gets the stream exactly as before; a copy of the bytes goes
 * to a Tee (the audio decoder for subtitles). HLS playlists are rewritten so every segment
 * also comes through the relay. Still a single connection to the provider.
 */
public final class TapProxy implements Runnable {
    public interface Tee {
        void data(byte[] b, int off, int len);
    }

    private static final class Target {
        String id, url, ua;
        Map<String, String> headers;
        Tee tee;
        Timeshift ts; // pause live TV: the player reads the recording instead of the provider
        // only addresses this relay handed out can be fetched through it
        final java.util.LinkedHashSet<String> allowed = new java.util.LinkedHashSet<String>();
    }

    private ServerSocket server;
    private final Map<String, Target> targets = new LinkedHashMap<String, Target>();
    private volatile Target current;
    private final SecureRandom rnd = new SecureRandom();

    public synchronized int port() throws IOException {
        if (server == null) {
            server = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
            Thread t = new Thread(this, "tap-proxy");
            t.setDaemon(true);
            t.start();
        }
        return server.getLocalPort();
    }

    /** Returns the address the player should open instead of url. */
    public synchronized String wrap(String url, Map<String, String> headers, Tee tee) throws IOException {
        Target t = new Target();
        byte[] r = new byte[12];
        rnd.nextBytes(r);
        t.id = b64(r);
        t.url = url;
        t.headers = new HashMap<String, String>(headers == null ? new HashMap<String, String>() : headers);
        t.ua = t.headers.remove("User-Agent");
        t.tee = tee;
        targets.put(t.id, t);
        while (targets.size() > 4) targets.remove(targets.keySet().iterator().next());
        current = t;
        return local(t, url);
    }

    /** A recording to play from: returns the address that starts at offset. */
    public synchronized String wrapTimeshift(Timeshift ts, Tee tee) throws IOException {
        Target t = new Target();
        byte[] r = new byte[12];
        rnd.nextBytes(r);
        t.id = b64(r);
        t.ts = ts;
        t.tee = tee;
        t.headers = new HashMap<String, String>();
        targets.put(t.id, t);
        while (targets.size() > 4) targets.remove(targets.keySet().iterator().next());
        current = t;
        lastTs = t;
        return tsUrl(0);
    }

    private Target lastTs;

    /** The recording from offset onwards. */
    public synchronized String tsUrl(long offset) throws IOException {
        if (lastTs == null) throw new IOException("no recording");
        current = lastTs;
        return "http://127.0.0.1:" + port() + "/ts/" + lastTs.id + "/" + Math.max(0, offset) + "/live.ts";
    }

    /** Stops copying to the old tee (the player itself keeps working). */
    public synchronized void detach() {
        current = null;
    }

    private String local(Target t, String upstream) throws IOException {
        String name = "s";
        try {
            String p = new URL(upstream).getPath();
            int slash = p.lastIndexOf('/');
            String last = slash >= 0 ? p.substring(slash + 1) : p;
            // keep the file name: the player picks HLS or MPEG-TS handling from it
            if (last.matches("[A-Za-z0-9._-]{1,80}")) name = last;
        } catch (Exception ignored) {
        }
        // Android's player recognises HLS by "m3u8" in the address
        if (upstream.toLowerCase(java.util.Locale.US).contains("m3u8") && !name.toLowerCase(java.util.Locale.US).endsWith(".m3u8")) name = name + ".m3u8";
        String enc = b64(upstream.getBytes("UTF-8"));
        synchronized (t.allowed) {
            t.allowed.add(enc);
            while (t.allowed.size() > 4000) {
                java.util.Iterator<String> it = t.allowed.iterator();
                it.next();
                it.remove();
            }
        }
        return "http://127.0.0.1:" + port() + "/t/" + t.id + "/" + enc + "/" + name;
    }

    public void run() {
        ServerSocket ss = server;
        while (ss != null && !ss.isClosed()) {
            try {
                final Socket s = ss.accept();
                Thread t = new Thread(new Runnable() {
                    public void run() {
                        try {
                            handle(s);
                        } catch (Throwable ignored) {
                        } finally {
                            try { s.close(); } catch (IOException ignored) { }
                        }
                    }
                }, "tap-conn");
                t.setDaemon(true);
                t.start();
            } catch (IOException e) {
                return;
            }
        }
    }

    private static String readLine(InputStream in) throws IOException {
        StringBuilder b = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0 && c != '\n') {
            if (c != '\r') b.append((char) c);
            if (b.length() > 16384) throw new IOException("header too long");
        }
        return b.toString();
    }

    private void handle(Socket s) throws IOException {
        s.setSoTimeout(60000);
        InputStream in = new BufferedInputStream(s.getInputStream());
        String req = readLine(in);
        String range = null, playerUa = null;
        String line;
        while ((line = readLine(in)).length() > 0) {
            int c = line.indexOf(':');
            if (c <= 0) continue;
            String name = line.substring(0, c).trim();
            if (name.equalsIgnoreCase("range")) range = line.substring(c + 1).trim();
            else if (name.equalsIgnoreCase("user-agent")) playerUa = line.substring(c + 1).trim();
        }
        OutputStream out = s.getOutputStream();
        String[] parts = req.split(" ");
        if (parts.length >= 2 && parts[1].startsWith("/ts/")) {
            serveRecording(parts[1], out);
            return;
        }
        if (parts.length < 2 || !parts[1].startsWith("/t/")) {
            status(out, 404, "text/plain");
            return;
        }
        String[] seg = parts[1].split("/");
        // "", "t", id, encoded url, name
        Target t;
        synchronized (this) {
            t = seg.length >= 4 ? targets.get(seg[2]) : null;
        }
        if (t == null) {
            status(out, 404, "text/plain");
            return;
        }
        boolean ok;
        synchronized (t.allowed) {
            ok = t.allowed.contains(seg[3]);
        }
        if (!ok) {
            status(out, 403, "text/plain");
            return;
        }
        String upstream = new String(unb64(seg[3]), "UTF-8");
        Map<String, String> h = new HashMap<String, String>(t.headers);
        if (range != null && !range.equals("bytes=0-")) h.put("Range", range);
        Http.Resp r;
        try {
            // with no identity chosen in the app, the provider sees the player's own, as without the relay
            r = Http.get(upstream, t.ua != null ? t.ua : playerUa, 15000, 30000, h);
        } catch (IOException e) {
            status(out, 502, "text/plain");
            return;
        }
        try {
            String type = r.contentType == null ? "" : r.contentType.toLowerCase();
            boolean playlist = type.contains("mpegurl") || r.finalUrl.split("\\?")[0].toLowerCase().endsWith(".m3u8");
            if (r.code >= 400) {
                status(out, r.code, "text/plain");
                return;
            }
            if (playlist) {
                String text = r.text(4 << 20);
                byte[] b = rewrite(t, text, r.finalUrl).getBytes("UTF-8");
                out.write(("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: " + b.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n").getBytes("UTF-8"));
                out.write(b);
                out.flush();
                return;
            }
            StringBuilder head = new StringBuilder("HTTP/1.1 ").append(r.code == 206 ? "206 Partial Content" : "200 OK").append("\r\n");
            head.append("Content-Type: ").append(r.contentType == null ? "video/mp2t" : r.contentType).append("\r\n");
            if (r.length >= 0) head.append("Content-Length: ").append(r.length).append("\r\n");
            String cr = r.conn != null ? r.conn.getHeaderField("Content-Range") : null;
            if (r.code == 206 && cr != null) head.append("Content-Range: ").append(cr).append("\r\n");
            head.append("Cache-Control: no-store\r\nConnection: close\r\n\r\n");
            out.write(head.toString().getBytes("UTF-8"));
            byte[] buf = new byte[32 * 1024 + 188];
            int carry = 0; // bytes of an unfinished 188-byte packet at the start of buf
            int n;
            boolean ts = true, first = true;
            while ((n = r.body.read(buf, carry, 32 * 1024)) > 0) {
                out.write(buf, carry, n);
                int have = carry + n;
                if (first && buf[0] != 0x47) ts = false; // not MPEG-TS (or encrypted): just relay
                first = false;
                Target cur = current;
                if (!ts || cur != t || t.tee == null) {
                    carry = 0;
                    continue;
                }
                // whole packets only, so parallel downloads never mix halves of packets
                int whole = have - have % 188;
                try {
                    if (whole > 0) t.tee.data(buf, 0, whole);
                } catch (Throwable ignored) {
                    // the subtitles side must never break playback
                }
                carry = have - whole;
                if (carry > 0) System.arraycopy(buf, whole, buf, 0, carry);
            }
            out.flush();
        } finally {
            r.close();
        }
    }

    private void serveRecording(String path, OutputStream out) throws IOException {
        String[] seg = path.split("/"); // "", "ts", id, offset, name
        Target t;
        synchronized (this) {
            t = seg.length >= 4 ? targets.get(seg[2]) : null;
        }
        long from;
        try {
            from = Long.parseLong(seg.length >= 4 ? seg[3] : "x");
        } catch (NumberFormatException e) {
            from = -1;
        }
        if (t == null || t.ts == null || from < 0) {
            status(out, 404, "text/plain");
            return;
        }
        out.write("HTTP/1.1 200 OK\r\nContent-Type: video/mp2t\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".getBytes("UTF-8"));
        InputStream in = t.ts.open(from);
        try {
            byte[] buf = new byte[188 * 174]; // whole packets
            int have = 0, n;
            while ((n = in.read(buf, have, buf.length - have)) > 0) {
                have += n;
                int whole = have - have % 188;
                if (whole == 0) continue;
                out.write(buf, 0, whole);
                Target cur = current;
                if (cur == t && t.tee != null) {
                    try {
                        t.tee.data(buf, 0, whole);
                    } catch (Throwable ignored) { }
                }
                have -= whole;
                if (have > 0) System.arraycopy(buf, whole, buf, 0, have);
            }
            out.flush();
        } finally {
            in.close();
        }
    }

    /** Makes every URI in an HLS playlist absolute and routes it through the relay. */
    String rewrite(Target t, String text, String base) throws IOException {
        StringBuilder sb = new StringBuilder(text.length() + 1024);
        for (String raw : text.split("\r?\n")) {
            String l = raw.trim();
            if (l.length() == 0) {
                sb.append('\n');
                continue;
            }
            if (l.charAt(0) != '#') {
                sb.append(local(t, new URL(new URL(base), l).toString())).append('\n');
                continue;
            }
            int u = l.indexOf("URI=\"");
            if (u >= 0) {
                int e = l.indexOf('"', u + 5);
                if (e > u) {
                    String abs = new URL(new URL(base), l.substring(u + 5, e)).toString();
                    // keys and init segments pass through without the decoder copy
                    l = l.substring(0, u + 5) + local(t, abs) + l.substring(e);
                }
            }
            sb.append(l).append('\n');
        }
        return sb.toString();
    }

    private static void status(OutputStream out, int code, String type) throws IOException {
        out.write(("HTTP/1.1 " + code + " Relay\r\nContent-Type: " + type + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").getBytes("UTF-8"));
        out.flush();
    }

    private static final char[] B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".toCharArray();

    static String b64(byte[] b) {
        StringBuilder sb = new StringBuilder();
        int i = 0;
        while (i + 2 < b.length) {
            int v = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8) | (b[i + 2] & 0xff);
            sb.append(B64[v >> 18]).append(B64[(v >> 12) & 63]).append(B64[(v >> 6) & 63]).append(B64[v & 63]);
            i += 3;
        }
        int rem = b.length - i;
        if (rem == 1) {
            int v = (b[i] & 0xff) << 16;
            sb.append(B64[v >> 18]).append(B64[(v >> 12) & 63]);
        } else if (rem == 2) {
            int v = ((b[i] & 0xff) << 16) | ((b[i + 1] & 0xff) << 8);
            sb.append(B64[v >> 18]).append(B64[(v >> 12) & 63]).append(B64[(v >> 6) & 63]);
        }
        return sb.toString();
    }

    static byte[] unb64(String s) {
        int[] map = new int[128];
        for (int i = 0; i < 64; i++) map[B64[i]] = i;
        int n = s.length() * 6 / 8;
        byte[] out = new byte[n];
        int acc = 0, bits = 0, o = 0;
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= 128) continue;
            acc = (acc << 6) | map[c];
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                if (o < n) out[o++] = (byte) (acc >> bits);
            }
        }
        return out;
    }
}
