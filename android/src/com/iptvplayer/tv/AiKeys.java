package com.iptvplayer.tv;

import android.content.Context;
import android.content.SharedPreferences;

import com.iptvplayer.core.GeminiToken;

import org.json.JSONObject;

/**
 * The Gemini API key for AI subtitles. A key can be built into the app at build time
 * (AiBuiltin, made by build.sh from GEMINI_API_KEY, never committed); a viewer's own key,
 * if saved, is used instead. The key stays on this side: the page only ever gets one-use
 * tokens locked to one model and one language.
 */
final class AiKeys {
    static String ws() {
        return "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage." + GeminiToken.version() + ".GenerativeService.BidiGenerateContentConstrained";
    }
    private static final String PAD = "MaMaDoX-TvPlayer";
    private final SharedPreferences prefs;
    private final String builtin;
    private int modelIndex;

    AiKeys(Context c) {
        // private app storage, outside the folder the page can read; backups are off
        prefs = c.getSharedPreferences("ai", Context.MODE_PRIVATE);
        builtin = unscramble(AiBuiltin.KEY);
    }

    private static String unscramble(byte[] b) {
        StringBuilder s = new StringBuilder();
        for (int i = 0; i < b.length; i++) s.append((char) ((b[i] ^ PAD.charAt(i % PAD.length())) & 0xff));
        return s.toString().trim();
    }

    private String own() {
        return prefs.getString("key", "");
    }

    private String key() {
        String k = own();
        return k.length() > 0 ? k : builtin;
    }

    synchronized JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("hasKey", key().length() > 0);
        o.put("ownKey", own().length() > 0);
        o.put("builtin", builtin.length() > 0);
        o.put("model", GeminiToken.MODELS[modelIndex]);
        return o;
    }

    /** A token for one session: {token, model, setup, ws}. */
    JSONObject token(String lang, String failedModel) throws Exception {
        String k, model;
        synchronized (this) {
            // the page reports when Google did not take the model: move on to the next one
            if (failedModel != null && failedModel.equals(GeminiToken.MODELS[modelIndex]) && modelIndex < GeminiToken.MODELS.length - 1) modelIndex++;
            k = key();
            model = GeminiToken.MODELS[modelIndex];
        }
        if (k.length() == 0) throw new GeminiToken.Failure("nokey", "Add a Gemini API key in Settings.");
        lang = GeminiToken.safeLang(lang);
        String token;
        try {
            token = GeminiToken.mint(GeminiToken.BASE, k, model, lang);
        } catch (GeminiToken.Failure f) {
            // not offered to this key or region: the next model, once
            if (!"model".equals(f.code)) throw f;
            synchronized (this) {
                if (modelIndex < GeminiToken.MODELS.length - 1) modelIndex++;
                model = GeminiToken.MODELS[modelIndex];
            }
            token = GeminiToken.mint(GeminiToken.BASE, k, model, lang);
        }
        JSONObject o = new JSONObject();
        o.put("token", token);
        o.put("model", model);
        o.put("setup", GeminiToken.setupJson(model, lang));
        o.put("ws", ws());
        return o;
    }

    /** Saves a viewer's key once Google accepts it; an empty key removes it. */
    void setKey(String k) throws Exception {
        k = k == null ? "" : k.trim();
        if (k.length() == 0) {
            prefs.edit().remove("key").commit();
            return;
        }
        if (!GeminiToken.looksLikeKey(k)) throw new GeminiToken.Failure("badkey", "That does not look like an API key. Copy it again from Google AI Studio.");
        try {
            GeminiToken.mint(GeminiToken.BASE, k, GeminiToken.MODELS[0], "en");
        } catch (GeminiToken.Failure f) {
            if (!"model".equals(f.code)) throw f;
            GeminiToken.mint(GeminiToken.BASE, k, GeminiToken.MODELS[GeminiToken.MODELS.length - 1], "en");
        }
        prefs.edit().putString("key", k).commit();
    }
}
