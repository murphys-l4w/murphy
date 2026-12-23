package com.murphy.sharedroom;

import android.webkit.CookieManager;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Checks the room site for a newer APK and streams it. InfinityFree's challenge
 * can answer any request, so both the manifest and the APK download retry once
 * with a freshly solved cookie.
 */
final class Updater {
    static final String MANIFEST = ChallengeSolver.SITE + "update.json";
    private static final int ATTEMPTS = 2;

    private Updater() {
    }

    /** @return the parsed update.json, or null when unavailable. */
    static JSONObject fetchManifest(String userAgent) {
        String text = fetchText(MANIFEST, userAgent);
        if (text == null) {
            return null;
        }
        try {
            return new JSONObject(text.trim());
        } catch (JSONException e) {
            return null;
        }
    }

    static String fetchText(String url, String userAgent) {
        for (int attempt = 0; attempt < ATTEMPTS; attempt++) {
            HttpURLConnection connection = open(url, userAgent);
            if (connection == null) {
                return null;
            }
            try {
                String body = read(connection.getInputStream());
                if (!isChallenge(body)) {
                    return body;
                }
                if (!refreshChallenge(userAgent)) {
                    return null;
                }
            } catch (IOException e) {
                return null;
            } finally {
                connection.disconnect();
            }
        }
        return null;
    }

    /** @return the APK stream (caller closes it), or null. */
    static InputStream openApk(String url, String userAgent) {
        for (int attempt = 0; attempt < ATTEMPTS; attempt++) {
            HttpURLConnection connection = open(url, userAgent);
            if (connection == null) {
                return null;
            }
            try {
                String type = connection.getContentType();
                if (type != null && type.startsWith("text/html")) {
                    boolean challenged = isChallenge(read(connection.getInputStream()))
                            && refreshChallenge(userAgent);
                    connection.disconnect();
                    if (challenged) {
                        continue;
                    }
                    return null;
                }
                return connection.getInputStream();
            } catch (IOException e) {
                connection.disconnect();
                return null;
            }
        }
        return null;
    }

    private static HttpURLConnection open(String url, String userAgent) {
        try {
            HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(10000);
            connection.setReadTimeout(20000);
            connection.setRequestProperty("User-Agent", userAgent);
            String cookie = CookieManager.getInstance().getCookie(ChallengeSolver.SITE);
            if (cookie != null && !cookie.isEmpty()) {
                connection.setRequestProperty("Cookie", cookie);
            }
            return connection;
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean isChallenge(String body) {
        return body != null && body.contains("aes.js") && body.contains("toNumbers");
    }

    private static boolean refreshChallenge(String userAgent) {
        String value = ChallengeSolver.solve(userAgent);
        if (value == null) {
            return false;
        }
        try {
            CookieManager cookies = CookieManager.getInstance();
            cookies.setCookie(ChallengeSolver.SITE, "__test=" + value + "; path=/; max-age=21600");
            cookies.flush();
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int n;
            while ((n = input.read(buffer)) != -1) {
                out.write(buffer, 0, n);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }
}
