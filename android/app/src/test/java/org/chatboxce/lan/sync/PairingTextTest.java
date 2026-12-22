package org.chatboxce.lan.sync;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.fail;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

public class PairingTextTest {

    static final String CODE = Base64Url.encode(new byte[16]);
    static final String PIN = Base64Url.encode(new byte[32]);

    static JSONObject valid() throws Exception {
        return new JSONObject()
            .put("v", 1)
            .put("id", "test-host_1")
            .put("name", "Example PC")
            .put("hosts", new JSONArray(Arrays.asList("192.168.1.20", "10.0.0.2")))
            .put("port", 41789)
            .put("fp", PIN)
            .put("code", CODE);
    }

    static String text(String json) {
        return "CBSYNC1:" + Base64Url.encode(json.getBytes(StandardCharsets.UTF_8));
    }

    private static void refused(String text) {
        try {
            PairingText.parse(text);
            fail("accepted: " + text);
        } catch (LanSyncException e) {
            assertEquals(LanSyncException.BAD_TEXT, e.code);
        }
    }

    private static void refused(String key, Object value) throws Exception {
        refused(text(valid().put(key, value).toString()));
    }

    @Test
    public void readsAValidText() throws Exception {
        PairingText parsed = PairingText.parse(" " + text(valid().toString()) + "\n");
        assertEquals("test-host_1", parsed.hostId);
        assertEquals("Example PC", parsed.name);
        assertEquals(Arrays.asList("192.168.1.20", "10.0.0.2"), parsed.hosts);
        assertEquals(41789, parsed.port);
        assertArrayEquals(new byte[32], parsed.pin);
        assertEquals(CODE, parsed.code);
    }

    @Test
    public void acceptsPrivateAndLinkLocalRangesOnly() throws Exception {
        for (String host : new String[] { "10.255.0.1", "172.16.0.1", "172.31.255.254", "192.168.0.1", "169.254.3.4" }) {
            PairingText.parse(text(valid().put("hosts", new JSONArray().put(host)).toString()));
        }
        String[] bad = {
            "8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.0.1", "169.253.0.1", "127.0.0.1", "0.0.0.0", "100.64.0.1",
            "192.168.1.256", "192.168.01.1", "192.168.1", "3232235777", "::1", "fd00::1", "pc.local", "example.com",
            "192.168.1.1.example.com", " 192.168.1.1", "192.168.1.1:80", "",
        };
        for (String host : bad) {
            refused("hosts", new JSONArray().put("192.168.1.20").put(host));
        }
    }

    @Test
    public void refusesWrongVersionSizesAndTypes() throws Exception {
        refused("v", 2);
        refused("v", "1");
        refused("port", 0);
        refused("port", 65536);
        refused("port", "41789");
        refused("port", 41789.5);
        refused("id", "");
        refused("id", "a b");
        refused("id", new String(new char[65]).replace('\0', 'a'));
        refused("name", new String(new char[65]).replace('\0', 'a'));
        refused("name", "two\nlines");
        refused("name", 5);
        refused("hosts", new JSONArray());
        refused("hosts", "192.168.1.20");
        refused("hosts", new JSONArray().put(5));
        JSONArray nine = new JSONArray();
        for (int i = 0; i < 9; i++) {
            nine.put("192.168.1." + i);
        }
        refused("hosts", nine);
        refused("fp", Base64Url.encode(new byte[31]));
        refused("fp", PIN + "=");
        refused("code", Base64Url.encode(new byte[15]));
        refused("code", "!" + CODE.substring(1));
        refused("extra", true);
    }

    @Test
    public void refusesOtherText() throws Exception {
        String good = text(valid().toString());
        refused((String) null);
        refused("");
        refused("https://example.com");
        refused("CBSYNC2:" + good.substring(8));
        refused(good + "=");
        refused(good.substring(0, 20) + "+" + good.substring(21));
        refused(text("not json"));
        refused(text("[1]"));
        refused("CBSYNC1:" + Base64Url.encode(new byte[] { '{', (byte) 0xff, '}' }));
        // Valid content, but over 1 KiB.
        refused(text(valid().toString() + new String(new char[800]).replace('\0', ' ')));
    }

    @Test
    public void base64RoundTripsAndRefusesSpareBits() {
        for (int length = 0; length < 40; length++) {
            byte[] bytes = new byte[length];
            new java.util.Random(length).nextBytes(bytes);
            assertArrayEquals(bytes, Base64Url.decode(Base64Url.encode(bytes)));
        }
        assertNull(Base64Url.decode("A"));
        assertNull(Base64Url.decode("AB"));
    }
}
