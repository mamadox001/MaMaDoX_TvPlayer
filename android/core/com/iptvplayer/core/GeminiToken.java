package com.iptvplayer.core;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Turns the Gemini API key into a one-use, short-lived token for one Live Translate session.
 * The key itself never reaches the page; the token is locked to one model and language.
 */
public final class GeminiToken {
    public static final String[] MODELS = {"gemini-4-live-translate", "gemini-3.5-live-translate-preview"};
    public static final String BASE = "https://generativelanguage.googleapis.com/";
    /** Live Translate takes ephemeral tokens on v1beta; v1alpha is the fallback. */
    public static final String[] VERSIONS = {"v1beta", "v1alpha"};
    private static volatile int versionIndex = 0;

    public static String version() {
        return VERSIONS[versionIndex];
    }
    private static final Pattern LANG = Pattern.compile("^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$");
    private static final Pattern KEY = Pattern.compile("^[A-Za-z0-9._-]{20,200}$");

    public static final class Failure extends IOException {
        public final String code;

        public Failure(String code, String msg) {
            super(msg);
            this.code = code;
        }
    }

    public static boolean looksLikeKey(String k) {
        return k != null && KEY.matcher(k).matches();
    }

    public static String safeLang(String lang) {
        return lang != null && LANG.matcher(lang).matches() ? lang : "en";
    }

    private static String iso(long ms) {
        SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        f.setTimeZone(TimeZone.getTimeZone("UTC"));
        return f.format(new Date(ms));
    }

    /** The setup the token is locked to; the page sends the same one when it connects. */
    public static String setupJson(String model, String lang) {
        return "{\"model\":\"models/" + model + "\",\"generationConfig\":{\"responseModalities\":[\"AUDIO\"],"
                + "\"translationConfig\":{\"targetLanguageCode\":\"" + safeLang(lang) + "\",\"echoTargetLanguage\":true}},"
                + "\"outputAudioTranscription\":{}}";
    }

    /**
     * Google's clock minus ours. Token times must be in Google's time: TV boxes often have a
     * wrong clock or time zone, which would make every token "expire in the past".
     */
    private static volatile long skewMs = 0;

    public static long skew() {
        return skewMs;
    }

    /** Returns the token name ("auth_tokens/..."). base is BASE, or a local stand-in in tests. */
    public static String mint(String base, String key, String model, String lang) throws IOException {
        for (int attempt = 0; ; attempt++) {
            try {
                return mintOnce(base, key, model, lang);
            } catch (Failure f) {
                if (attempt >= 2) throw f;
                // the answer carried Google's time (see mintOnce): try again with it
                if ("clock".equals(f.code)) continue;
                // this API version does not offer tokens here: use the other one
                if ("noapi".equals(f.code) && versionIndex < VERSIONS.length - 1) {
                    versionIndex++;
                    continue;
                }
                throw f;
            }
        }
    }

    private static String mintOnce(String base, String key, String model, String lang) throws IOException {
        long now = System.currentTimeMillis() + skewMs;
        // the token must outlive the session (up to an hour); a new session must start within a minute
        String body = "{\"expireTime\":\"" + iso(now + 65 * 60 * 1000L) + "\",\"newSessionExpireTime\":\"" + iso(now + 60 * 1000L)
                + "\",\"uses\":1,\"bidiGenerateContentSetup\":" + setupJson(model, lang) + "}";
        HttpURLConnection c;
        int code;
        String text;
        try {
            c = (HttpURLConnection) new URL(base + version() + "/auth_tokens").openConnection();
            c.setConnectTimeout(12000);
            c.setReadTimeout(15000);
            c.setRequestMethod("POST");
            c.setDoOutput(true);
            c.setUseCaches(false);
            c.setRequestProperty("Content-Type", "application/json");
            c.setRequestProperty("x-goog-api-key", key);
            byte[] b = body.getBytes("UTF-8");
            c.setFixedLengthStreamingMode(b.length);
            OutputStream os = c.getOutputStream();
            os.write(b);
            os.close();
            code = c.getResponseCode();
            long server = c.getHeaderFieldDate("Date", 0);
            // Date has 1 s resolution: aim at the middle of that second
            if (server > 0) skewMs = server + 500 - System.currentTimeMillis();
            InputStream in = code >= 400 ? c.getErrorStream() : c.getInputStream();
            text = read(in);
            c.disconnect();
        } catch (IOException e) {
            throw new Failure("offline", "The app could not reach Google. Check the internet connection.");
        }
        if (code == 200) {
            Matcher m = Pattern.compile("\"name\"\\s*:\\s*\"(auth_tokens/[^\"]+)\"").matcher(text);
            if (m.find()) return m.group(1);
            throw new Failure("error", "Google sent an answer the app could not read.");
        }
        String msg = "";
        Matcher m = Pattern.compile("\"message\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"").matcher(text);
        if (m.find()) msg = m.group(1);
        String all = code + " " + text;
        if (all.matches("(?s).*(expire_?[tT]ime|in the future|in the past).*"))
            throw new Failure("clock", "This device's clock is wrong. Set the date and time automatically in the TV settings.");
        if (code == 401 || code == 403 || all.matches("(?s).*(API[_ ]?key|API_KEY_INVALID|PERMISSION_DENIED).*"))
            throw new Failure("badkey", "Google refused the Gemini API key.");
        if (code == 429 || all.contains("RESOURCE_EXHAUSTED") || all.toLowerCase(Locale.US).contains("quota"))
            throw new Failure("quota", "The Gemini quota is used up for now. Try again later.");
        if (code == 404 && all.matches("(?s).*[Mm]odel.*"))
            throw new Failure("model", "Google does not offer this model: " + msg);
        if (code == 404)
            throw new Failure("noapi", "Google does not offer AI subtitle tokens here: " + msg);
        throw new Failure("error", "Google answered " + code + (msg.length() > 0 ? ": " + msg : ""));
    }

    private static String read(InputStream in) throws IOException {
        if (in == null) return "";
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] b = new byte[8192];
        int n, total = 0;
        while ((n = in.read(b)) > 0 && (total += n) < 1 << 20) o.write(b, 0, n);
        in.close();
        return o.toString("UTF-8");
    }
}
