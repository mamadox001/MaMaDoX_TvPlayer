package com.iptvplayer.tv;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.security.SecureRandom;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;

/**
 * TVs on the same Wi-Fi find each other, pair once with a code shown on the other TV, then
 * share favorites, watch history and resume points (and, on request, a full copy). Nothing
 * leaves the home network. The page decides what is shared and how it is merged.
 */
final class LanSync {
    static final int UDP = 8726, HTTP = 8727;
    private final MainActivity act;
    private final SharedPreferences prefs;
    private final SecureRandom rnd = new SecureRandom();
    final String id;
    final String name;
    private volatile boolean running;
    private ServerSocket server;
    private DatagramSocket udp;
    private WifiManager.MulticastLock lock;
    private final Map<String, JSONObject> peers = new HashMap<>(); // found on the network: id -> {id,name,ip,seen}
    private volatile String shared = "{}"; // what paired TVs may read (from the page)
    private volatile String full = "{}"; // the full copy, for 'copy from a TV'
    private String pendingFrom, pendingCode;
    private long pendingAt;

    LanSync(MainActivity a) {
        act = a;
        prefs = a.getSharedPreferences("lansync", Context.MODE_PRIVATE);
        String i = prefs.getString("id", "");
        if (i.length() == 0) {
            i = Long.toString(rnd.nextLong() & Long.MAX_VALUE, 36);
            prefs.edit().putString("id", i).apply();
        }
        id = i;
        String model = Build.MODEL == null ? "TV" : Build.MODEL;
        name = prefs.getString("name", model + " " + id.substring(0, Math.min(3, id.length())).toUpperCase());
    }

    // ------------------------------------------------------------------ state for the page

    synchronized JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("on", running);
        o.put("id", id);
        o.put("name", name);
        JSONArray found = new JSONArray();
        long now = System.currentTimeMillis();
        for (JSONObject p : peers.values()) if (now - p.optLong("seen") < 20000) found.put(p);
        o.put("found", found);
        JSONArray paired = new JSONArray();
        JSONObject all = pairs();
        Iterator<String> it = all.keys();
        while (it.hasNext()) {
            JSONObject p = all.getJSONObject(it.next());
            JSONObject q = new JSONObject();
            q.put("id", p.optString("id"));
            q.put("name", p.optString("name"));
            JSONObject live = peers.get(p.optString("id"));
            q.put("online", live != null && now - live.optLong("seen") < 20000);
            paired.put(q);
        }
        o.put("paired", paired);
        return o;
    }

    void setShared(String json, String fullJson) {
        if (json != null) shared = json;
        if (fullJson != null) full = fullJson;
    }

    private JSONObject pairs() {
        try {
            return new JSONObject(prefs.getString("pairs", "{}"));
        } catch (Exception e) {
            return new JSONObject();
        }
    }

    private void savePair(String pid, String pname, String secret) throws Exception {
        JSONObject all = pairs();
        JSONObject p = new JSONObject();
        p.put("id", pid);
        p.put("name", pname);
        p.put("secret", secret);
        all.put(pid, p);
        prefs.edit().putString("pairs", all.toString()).apply();
    }

    void unpair(String pid) {
        JSONObject all = pairs();
        all.remove(pid);
        prefs.edit().putString("pairs", all.toString()).apply();
    }

    // ------------------------------------------------------------------ on / off

    synchronized void start() {
        if (running) return;
        running = true;
        try {
            WifiManager wm = (WifiManager) act.getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wm != null) {
                lock = wm.createMulticastLock("mamadox-sync");
                lock.setReferenceCounted(false);
                lock.acquire();
            }
        } catch (Throwable ignored) { }
        thread("sync-http", new Runnable() {
            public void run() {
                serve();
            }
        });
        thread("sync-udp", new Runnable() {
            public void run() {
                listen();
            }
        });
        thread("sync-hello", new Runnable() {
            public void run() {
                while (running) {
                    announce();
                    try { Thread.sleep(5000); } catch (InterruptedException e) { return; }
                }
            }
        });
    }

    synchronized void stop() {
        running = false;
        try { if (server != null) server.close(); } catch (IOException ignored) { }
        if (udp != null) udp.close();
        try { if (lock != null) lock.release(); } catch (Throwable ignored) { }
        server = null;
        udp = null;
    }

    private static void thread(String n, Runnable r) {
        Thread t = new Thread(r, n);
        t.setDaemon(true);
        t.start();
    }

    // ------------------------------------------------------------------ discovery

    private void announce() {
        try {
            JSONObject o = new JSONObject();
            o.put("app", "mamadox-sync");
            o.put("id", id);
            o.put("name", name);
            byte[] b = o.toString().getBytes("UTF-8");
            DatagramSocket s = new DatagramSocket();
            s.setBroadcast(true);
            s.send(new DatagramPacket(b, b.length, InetAddress.getByName("255.255.255.255"), UDP));
            s.close();
        } catch (Throwable ignored) { }
    }

    private void listen() {
        try {
            DatagramSocket s = new DatagramSocket(null);
            s.setReuseAddress(true);
            s.bind(new InetSocketAddress(UDP));
            udp = s;
            byte[] buf = new byte[2048];
            while (running) {
                DatagramPacket p = new DatagramPacket(buf, buf.length);
                s.receive(p);
                try {
                    JSONObject o = new JSONObject(new String(p.getData(), 0, p.getLength(), "UTF-8"));
                    if (!"mamadox-sync".equals(o.optString("app")) || id.equals(o.optString("id"))) continue;
                    JSONObject peer = new JSONObject();
                    peer.put("id", o.optString("id"));
                    String nm = o.optString("name").replaceAll("[\\p{Cntrl}]", "");
                    peer.put("name", nm.substring(0, Math.min(40, nm.length())));
                    peer.put("ip", p.getAddress().getHostAddress());
                    peer.put("seen", System.currentTimeMillis());
                    synchronized (this) {
                        peers.put(peer.getString("id"), peer);
                    }
                } catch (Exception ignored) { }
            }
        } catch (Throwable t) {
            if (running) Log.w(MainActivity.TAG, "sync udp", t);
        }
    }

    // ------------------------------------------------------------------ server (the other TVs ask)

    private void serve() {
        try {
            ServerSocket ss = new ServerSocket();
            ss.setReuseAddress(true);
            ss.bind(new InetSocketAddress(HTTP));
            server = ss;
            while (running) {
                final Socket s = ss.accept();
                thread("sync-conn", new Runnable() {
                    public void run() {
                        try {
                            s.setSoTimeout(15000);
                            handle(s);
                        } catch (Throwable ignored) {
                        } finally {
                            try { s.close(); } catch (IOException ignored) { }
                        }
                    }
                });
            }
        } catch (Throwable t) {
            if (running) Log.w(MainActivity.TAG, "sync http", t);
        }
    }

    private void handle(Socket s) throws Exception {
        InputStream in = new BufferedInputStream(s.getInputStream());
        String req = line(in);
        int len = 0;
        String secret = "", l;
        while ((l = line(in)).length() > 0) {
            int c = l.indexOf(':');
            if (c <= 0) continue;
            String k = l.substring(0, c).trim().toLowerCase();
            String v = l.substring(c + 1).trim();
            if (k.equals("content-length")) len = Math.min(64 * 1024, Integer.parseInt(v));
            else if (k.equals("x-sync")) secret = v;
        }
        byte[] body = new byte[len];
        int got = 0;
        while (got < len) {
            int n = in.read(body, got, len - got);
            if (n < 0) break;
            got += n;
        }
        String path = req.split(" ").length > 1 ? req.split(" ")[1] : "/";
        OutputStream out = s.getOutputStream();
        JSONObject b = got > 0 ? new JSONObject(new String(body, 0, got, "UTF-8")) : new JSONObject();
        if (path.equals("/pair")) {
            // another TV asks to pair: show a code here, the viewer types it there
            synchronized (this) {
                pendingFrom = b.optString("id");
                pendingCode = String.valueOf(1000 + rnd.nextInt(9000));
                pendingAt = System.currentTimeMillis();
            }
            JSONObject ev = new JSONObject();
            ev.put("t", "sync");
            ev.put("ev", "code");
            ev.put("from", b.optString("name"));
            ev.put("code", pendingCode);
            act.emit(ev);
            send(out, 200, "{}");
            return;
        }
        if (path.equals("/pair/confirm")) {
            boolean ok;
            synchronized (this) {
                ok = pendingCode != null && pendingCode.equals(b.optString("code")) && b.optString("id").equals(pendingFrom) && System.currentTimeMillis() - pendingAt < 120000;
                pendingCode = null;
            }
            if (!ok) {
                send(out, 403, "{}");
                return;
            }
            byte[] r = new byte[24];
            rnd.nextBytes(r);
            String sec = android.util.Base64.encodeToString(r, android.util.Base64.NO_WRAP | android.util.Base64.URL_SAFE);
            savePair(b.optString("id"), b.optString("name"), sec);
            JSONObject ev = new JSONObject();
            ev.put("t", "sync");
            ev.put("ev", "paired");
            ev.put("name", b.optString("name"));
            act.emit(ev);
            JSONObject o = new JSONObject();
            o.put("secret", sec);
            o.put("id", id);
            o.put("name", name);
            send(out, 200, o.toString());
            return;
        }
        // everything else needs a paired TV
        String peerId = null;
        JSONObject all = pairs();
        Iterator<String> it = all.keys();
        while (it.hasNext()) {
            String k = it.next();
            if (all.getJSONObject(k).optString("secret").equals(secret) && secret.length() > 0) peerId = k;
        }
        if (peerId == null) {
            send(out, 403, "{}");
            return;
        }
        if (path.equals("/data")) send(out, 200, shared);
        else if (path.equals("/full")) send(out, 200, full);
        else send(out, 404, "{}");
    }

    private static String line(InputStream in) throws IOException {
        StringBuilder b = new StringBuilder();
        int c;
        while ((c = in.read()) >= 0 && c != '\n') {
            if (c != '\r') b.append((char) c);
            if (b.length() > 8192) throw new IOException("too long");
        }
        return b.toString();
    }

    private static void send(OutputStream out, int code, String body) throws IOException {
        byte[] b = body.getBytes("UTF-8");
        out.write(("HTTP/1.1 " + code + " X\r\nContent-Type: application/json\r\nContent-Length: " + b.length + "\r\nConnection: close\r\n\r\n").getBytes("UTF-8"));
        out.write(b);
        out.flush();
    }

    // ------------------------------------------------------------------ client (this TV asks)

    private String ipOf(String pid) {
        synchronized (this) {
            JSONObject p = peers.get(pid);
            return p == null ? null : p.optString("ip");
        }
    }

    private String call(String ip, String path, String secret, JSONObject body) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL("http://" + ip + ":" + HTTP + path).openConnection();
        c.setConnectTimeout(5000);
        c.setReadTimeout(15000);
        if (secret != null) c.setRequestProperty("X-Sync", secret);
        if (body != null) {
            byte[] b = body.toString().getBytes("UTF-8");
            c.setDoOutput(true);
            c.setRequestMethod("POST");
            c.setRequestProperty("Content-Type", "application/json");
            c.setFixedLengthStreamingMode(b.length);
            OutputStream o = c.getOutputStream();
            o.write(b);
            o.close();
        }
        int code = c.getResponseCode();
        if (code != 200) throw new IOException("answer " + code);
        InputStream in = c.getInputStream();
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0 && o.size() < (8 << 20)) o.write(buf, 0, n);
        in.close();
        return o.toString("UTF-8");
    }

    /** Asks the other TV to show a code. */
    void pairStart(String pid) throws Exception {
        String ip = ipOf(pid);
        if (ip == null) throw new IOException("That TV is not on the network any more.");
        JSONObject b = new JSONObject();
        b.put("id", id);
        b.put("name", name);
        call(ip, "/pair", null, b);
    }

    /** Sends the code typed here; the other TV answers with the shared secret. */
    void pairFinish(String pid, String code) throws Exception {
        String ip = ipOf(pid);
        if (ip == null) throw new IOException("That TV is not on the network any more.");
        JSONObject b = new JSONObject();
        b.put("id", id);
        b.put("name", name);
        b.put("code", code);
        JSONObject r;
        try {
            r = new JSONObject(call(ip, "/pair/confirm", null, b));
        } catch (IOException e) {
            throw new IOException("The code was not right. Try again.");
        }
        savePair(r.optString("id", pid), r.optString("name"), r.getString("secret"));
    }

    /** What a paired TV shares ('data') or its full copy ('full'). */
    String fetch(String pid, String what) throws Exception {
        JSONObject p = pairs().optJSONObject(pid);
        String ip = ipOf(pid);
        if (p == null || ip == null) throw new IOException("That TV is off or not on this Wi-Fi.");
        return call(ip, "full".equals(what) ? "/full" : "/data", p.optString("secret"), null);
    }
}
