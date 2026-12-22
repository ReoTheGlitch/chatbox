package org.chatboxce.lan.sync;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** The content of the pairing QR code. Anyone can make a QR code, so everything is checked. */
public final class PairingText {

    private static final String PREFIX = "CBSYNC1:";
    private static final int MAX_BYTES = 1024;
    private static final int MAX_HOSTS = 8;
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_-]{1,64}");
    private static final HashSet<String> KEYS = new HashSet<>(Arrays.asList("v", "id", "name", "hosts", "port", "fp", "code"));

    public final String hostId;
    public final String name;
    public final List<String> hosts;
    public final int port;
    public final byte[] pin;
    public final String code;

    private PairingText(String hostId, String name, List<String> hosts, int port, byte[] pin, String code) {
        this.hostId = hostId;
        this.name = name;
        this.hosts = hosts;
        this.port = port;
        this.pin = pin;
        this.code = code;
    }

    public static PairingText parse(String input) throws LanSyncException {
        if (input == null || input.length() > MAX_BYTES * 2) {
            throw bad();
        }
        // Pasted text often ends in a line break.
        String text = input.trim();
        if (text.length() > MAX_BYTES || !text.startsWith(PREFIX)) {
            throw bad();
        }
        byte[] bytes = Base64Url.decode(text.substring(PREFIX.length()));
        if (bytes == null) {
            throw bad();
        }
        try {
            String json = StandardCharsets.UTF_8
                .newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString();
            return read(new JSONObject(json));
        } catch (CharacterCodingException | JSONException e) {
            throw bad();
        }
    }

    private static PairingText read(JSONObject json) throws JSONException, LanSyncException {
        for (Iterator<String> keys = json.keys(); keys.hasNext(); ) {
            if (!KEYS.contains(keys.next())) {
                throw bad();
            }
        }
        if (integer(json.get("v")) != 1) {
            throw bad();
        }
        String id = string(json.get("id"));
        String name = string(json.get("name"));
        int port = integer(json.get("port"));
        byte[] pin = Base64Url.decode(string(json.get("fp")));
        String code = string(json.get("code"));
        byte[] codeBytes = Base64Url.decode(code);
        if (!ID.matcher(id).matches() || name.codePointCount(0, name.length()) > 64 || port < 1 || port > 65535) {
            throw bad();
        }
        for (int i = 0; i < name.length(); i++) {
            if (Character.isISOControl(name.charAt(i))) {
                throw bad();
            }
        }
        if (pin == null || pin.length != 32 || codeBytes == null || codeBytes.length != 16) {
            throw bad();
        }
        JSONArray array = json.getJSONArray("hosts");
        if (array.length() < 1 || array.length() > MAX_HOSTS) {
            throw bad();
        }
        LinkedHashSet<String> hosts = new LinkedHashSet<>();
        for (int i = 0; i < array.length(); i++) {
            String host = string(array.get(i));
            if (!Addresses.isLocalIpv4(host)) {
                throw bad();
            }
            hosts.add(host);
        }
        return new PairingText(id, name, new ArrayList<>(hosts), port, pin, code);
    }

    // org.json converts between types on request; these accept only the type that was written.

    private static String string(Object value) throws LanSyncException {
        if (value instanceof String) {
            return (String) value;
        }
        throw bad();
    }

    private static int integer(Object value) throws LanSyncException {
        if (value instanceof Integer) {
            return (Integer) value;
        }
        throw bad();
    }

    private static LanSyncException bad() {
        return new LanSyncException(LanSyncException.BAD_TEXT, "This is not a valid pairing code");
    }
}
