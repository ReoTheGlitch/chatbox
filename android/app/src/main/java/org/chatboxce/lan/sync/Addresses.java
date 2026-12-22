package org.chatboxce.lan.sync;

import java.net.InetAddress;
import java.net.UnknownHostException;
import java.util.regex.Pattern;

/** The only addresses sync connects to: private or link-local IPv4, written as numbers. Never resolves a name. */
public final class Addresses {

    private static final String PART = "(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
    private static final Pattern IPV4 = Pattern.compile(PART + "\\." + PART + "\\." + PART + "\\." + PART);

    private Addresses() {}

    public static boolean isLocalIpv4(String text) {
        if (text == null || !IPV4.matcher(text).matches()) {
            return false;
        }
        String[] parts = text.split("\\.");
        int a = Integer.parseInt(parts[0]);
        int b = Integer.parseInt(parts[1]);
        return a == 10 || (a == 172 && b >= 16 && b <= 31) || (a == 192 && b == 168) || (a == 169 && b == 254);
    }

    /** The address for a text that passed {@link #isLocalIpv4}; built from the numbers, so no lookup happens. */
    static InetAddress parse(String text) throws UnknownHostException {
        String[] parts = text.split("\\.");
        byte[] bytes = new byte[4];
        for (int i = 0; i < 4; i++) {
            bytes[i] = (byte) Integer.parseInt(parts[i]);
        }
        return InetAddress.getByAddress(bytes);
    }
}
