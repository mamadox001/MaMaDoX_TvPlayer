package com.iptvplayer.tv;

import android.content.Context;
import android.content.SharedPreferences;

import com.iptvplayer.core.GeminiToken;

import org.json.JSONObject;

/**
 * The viewer's own Gemini API key for AI subtitles. No key ships with the app. The key is
 * kept encrypted with the Android Keystore (Android 6 and later), in private storage the page
 * cannot read; the page only ever gets one-use tokens locked to one model and one language.
 */
final class AiKeys {
    static String ws() {
        return "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage." + GeminiToken.version() + ".GenerativeService.BidiGenerateContentConstrained";
    }
    private static final String ALIAS = "gemini-key";
    private final SharedPreferences prefs;
    private int modelIndex;

    AiKeys(Context c) {
        // private app storage, outside the folder the page can read; backups are off
        prefs = c.getSharedPreferences("ai", Context.MODE_PRIVATE);
    }

    private static javax.crypto.SecretKey secret() throws Exception {
        java.security.KeyStore ks = java.security.KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        if (ks.containsAlias(ALIAS)) return ((java.security.KeyStore.SecretKeyEntry) ks.getEntry(ALIAS, null)).getSecretKey();
        javax.crypto.KeyGenerator g = javax.crypto.KeyGenerator.getInstance("AES", "AndroidKeyStore");
        g.init(new android.security.keystore.KeyGenParameterSpec.Builder(ALIAS,
                android.security.keystore.KeyProperties.PURPOSE_ENCRYPT | android.security.keystore.KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(android.security.keystore.KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(android.security.keystore.KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return g.generateKey();
    }

    private String own() {
        String v = prefs.getString("key", "");
        if (v.length() == 0) return "";
        if (!v.startsWith("enc:")) return v; // saved before encryption was available
        try {
            byte[] all = android.util.Base64.decode(v.substring(4), android.util.Base64.NO_WRAP);
            javax.crypto.Cipher c = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
            c.init(javax.crypto.Cipher.DECRYPT_MODE, secret(), new javax.crypto.spec.GCMParameterSpec(128, all, 0, 12));
            return new String(c.doFinal(all, 12, all.length - 12), "UTF-8");
        } catch (Throwable t) {
            return ""; // the keystore was reset: the viewer adds the key again
        }
    }

    private void saveOwn(String k) {
        String v = k;
        if (android.os.Build.VERSION.SDK_INT >= 23) {
            try {
                javax.crypto.Cipher c = javax.crypto.Cipher.getInstance("AES/GCM/NoPadding");
                c.init(javax.crypto.Cipher.ENCRYPT_MODE, secret());
                byte[] iv = c.getIV(), ct = c.doFinal(k.getBytes("UTF-8"));
                byte[] all = new byte[iv.length + ct.length];
                System.arraycopy(iv, 0, all, 0, iv.length);
                System.arraycopy(ct, 0, all, iv.length, ct.length);
                if (iv.length == 12) v = "enc:" + android.util.Base64.encodeToString(all, android.util.Base64.NO_WRAP);
            } catch (Throwable ignored) {
                // no usable keystore on this box: private storage only
            }
        }
        prefs.edit().putString("key", v).commit();
    }

    private String key() {
        return own();
    }

    synchronized JSONObject status() throws Exception {
        JSONObject o = new JSONObject();
        o.put("hasKey", key().length() > 0);
        o.put("ownKey", own().length() > 0);
        o.put("builtin", false);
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
        saveOwn(k);
    }
}
