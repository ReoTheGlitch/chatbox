package org.chatboxce.lan.sync;

/** Strict base64url without padding. java.util.Base64 needs Android 8; this app supports Android 6. */
final class Base64Url {

    private static final String ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

    private Base64Url() {}

    static String encode(byte[] data) {
        StringBuilder out = new StringBuilder((data.length * 4 + 2) / 3);
        int buffer = 0;
        int bits = 0;
        for (byte b : data) {
            buffer = (buffer << 8) | (b & 0xff);
            bits += 8;
            while (bits >= 6) {
                bits -= 6;
                out.append(ALPHABET.charAt((buffer >> bits) & 63));
            }
        }
        if (bits > 0) {
            out.append(ALPHABET.charAt((buffer << (6 - bits)) & 63));
        }
        return out.toString();
    }

    /** @return the bytes, or null if the text is not the one canonical encoding of them. */
    static byte[] decode(String text) {
        if (text == null || text.length() % 4 == 1) {
            return null;
        }
        byte[] out = new byte[text.length() * 3 / 4];
        int buffer = 0;
        int bits = 0;
        int at = 0;
        for (int i = 0; i < text.length(); i++) {
            int value = ALPHABET.indexOf(text.charAt(i));
            if (value < 0) {
                return null;
            }
            buffer = (buffer << 6) | value;
            bits += 6;
            if (bits >= 8) {
                bits -= 8;
                out[at++] = (byte) (buffer >> bits);
            }
        }
        return (buffer & ((1 << bits) - 1)) == 0 ? out : null;
    }
}
