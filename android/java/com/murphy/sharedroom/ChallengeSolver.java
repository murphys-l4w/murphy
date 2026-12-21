package com.murphy.sharedroom;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import javax.crypto.Cipher;
import javax.crypto.spec.IvParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Solves InfinityFree's aes.js browser challenge natively, so the WebView's
 * API requests can be retried with a fresh __test cookie when the free host
 * answers them with its challenge page instead of JSON.
 */
final class ChallengeSolver {
    static final String SITE = "https://murphysl4w.rf.gd/";
    private static final Pattern CHALLENGE = Pattern.compile(
            "a=toNumbers\\(\"([0-9a-f]+)\"\\),b=toNumbers\\(\"([0-9a-f]+)\"\\),"
                    + "c=toNumbers\\(\"([0-9a-f]+)\"\\)");

    private ChallengeSolver() {
    }

    /** @return the __test cookie value, or null when no challenge was found. */
    static String solve(String userAgent) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(SITE).openConnection();
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(8000);
            connection.setRequestProperty("User-Agent", userAgent);
            String html = read(connection.getInputStream());
            Matcher m = CHALLENGE.matcher(html);
            if (!m.find()) {
                return null;
            }
            Cipher cipher = Cipher.getInstance("AES/CBC/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE,
                    new SecretKeySpec(hex(m.group(1)), "AES"),
                    new IvParameterSpec(hex(m.group(2))));
            return toHex(cipher.doFinal(hex(m.group(3))));
        } catch (Exception e) {
            return null;
        } finally {
            if (connection != null) {
                connection.disconnect();
            }
        }
    }

    private static String read(InputStream in) throws Exception {
        try (InputStream input = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096];
            int n;
            while ((n = input.read(buffer)) != -1) {
                out.write(buffer, 0, n);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }

    private static byte[] hex(String s) {
        byte[] out = new byte[s.length() / 2];
        for (int i = 0; i + 1 < s.length(); i += 2) {
            out[i / 2] = (byte) ((Character.digit(s.charAt(i), 16) << 4)
                    | Character.digit(s.charAt(i + 1), 16));
        }
        return out;
    }

    private static String toHex(byte[] bytes) {
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = "0123456789abcdef".charAt(v >>> 4);
            out[i * 2 + 1] = "0123456789abcdef".charAt(v & 0x0F);
        }
        return new String(out);
    }
}
