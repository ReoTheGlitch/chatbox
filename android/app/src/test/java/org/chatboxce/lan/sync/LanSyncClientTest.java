package org.chatboxce.lan.sync;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.BeforeClass;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;
import org.junit.rules.Timeout;

public class LanSyncClientTest {

    private static final String A = "192.168.1.10";
    private static final String B = "192.168.1.11";
    private static final String C = "10.0.0.3";
    private static final String TOKEN = Base64Url.encode(new byte[32]);
    private static final String PAIRED =
        "{\"token\":\"" + TOKEN + "\",\"deviceId\":\"d1\",\"hostId\":\"test-host\",\"hostName\":\"Example PC\"}";

    private static TestPc.Identity identity;
    private static TestPc.Identity stranger;

    @Rule
    public final TemporaryFolder folder = new TemporaryFolder();

    @Rule
    public final Timeout limit = Timeout.seconds(60);

    private final Timeouts timeouts = new Timeouts();
    private final FakeNetwork network = new FakeNetwork();
    private final MemoryKeys keys = new MemoryKeys();
    private final List<LanSyncClient.Endpoint> discovered = new ArrayList<>();
    private final AtomicInteger searches = new AtomicInteger();
    private final List<Route> routes = new ArrayList<>(Collections.singletonList(network));
    private TestPc pc;
    private TestPc other;
    private CredentialStore store;
    private LanSyncClient client;

    @BeforeClass
    public static void certificates() throws Exception {
        identity = TestPc.Identity.generate();
        stranger = TestPc.Identity.generate();
    }

    @Before
    public void start() throws Exception {
        pc = new TestPc(identity);
        other = new TestPc(stranger);
        store = new CredentialStore(new File(folder.getRoot(), "pairing"), keys);
        client = new LanSyncClient(
            store,
            () -> routes,
            (hostId, cancel) -> {
                assertEquals("test-host", hostId);
                searches.incrementAndGet();
                return discovered;
            },
            timeouts
        );
    }

    @After
    public void stop() throws Exception {
        pc.close();
        other.close();
    }

    private String pairingText(int port, String... hosts) throws Exception {
        JSONObject json = PairingTextTest.valid()
            .put("id", "test-host")
            .put("port", port)
            .put("fp", Base64Url.encode(identity.pin))
            .put("hosts", new JSONArray(Arrays.asList(hosts)));
        return PairingTextTest.text(json.toString());
    }

    private void paired(String... hosts) throws Exception {
        store.save(new Pairing("test-host", "Example PC", Arrays.asList(hosts), pc.port(), identity.pin, TOKEN, null));
    }

    private LanSyncClient.Response sync(String body) throws LanSyncException {
        return client.sync(Body.of(body), new Cancel());
    }

    private void failsWith(String code, String body) {
        try {
            sync(body);
            fail("expected " + code);
        } catch (LanSyncException e) {
            assertEquals(code, e.code);
        }
    }

    private void pairingFailsWith(String code) throws Exception {
        try {
            client.pair(pairingText(pc.port(), A), "Example phone", new Cancel());
            fail("expected " + code);
        } catch (LanSyncException e) {
            assertEquals(code, e.code);
        }
        assertNull(store.load());
    }

    @Test
    public void pairsAndKeepsTheTokenEncrypted() throws Exception {
        network.at(A, pc.port());
        pc.handler = TestPc.reply(200, PAIRED);
        Pairing pairing = client.pair(pairingText(pc.port(), A), "Example phone", new Cancel());
        assertEquals("test-host", pairing.hostId);
        assertEquals("Example PC", pairing.hostName);
        assertEquals(A, pairing.lastAddress);
        TestPc.Request request = pc.requests.get(0);
        assertEquals("POST /v1/pair HTTP/1.1", request.line);
        assertEquals("application/json; charset=utf-8", request.headers.get("content-type"));
        assertNull(request.headers.get("authorization"));
        assertNull(request.headers.get("origin"));
        assertNull(request.headers.get("cookie"));
        assertEquals(PairingTextTest.CODE, new JSONObject(request.text()).getString("code"));
        assertEquals("Example phone", new JSONObject(request.text()).getString("deviceName"));
        assertEquals(TOKEN, store.load().token);
        String file = new String(Files.readAllBytes(new File(folder.getRoot(), "pairing").toPath()), StandardCharsets.ISO_8859_1);
        assertFalse(file.contains(TOKEN));
        assertFalse(file.contains("test-host"));
    }

    @Test
    public void pairingStatusCodes() throws Exception {
        network.at(A, pc.port());
        pc.handler = TestPc.reply(403, "{\"error\":\"bad-code\"}");
        pairingFailsWith(LanSyncException.BAD_CODE);
        pc.handler = TestPc.reply(410, "{\"error\":\"expired\"}");
        pairingFailsWith(LanSyncException.EXPIRED);
        pc.handler = TestPc.reply(404, "");
        pairingFailsWith(LanSyncException.FAILED);
        pc.handler = TestPc.reply(200, "nonsense");
        pairingFailsWith(LanSyncException.FAILED);
        pc.handler = TestPc.reply(200, PAIRED.replace("test-host", "another-host"));
        pairingFailsWith(LanSyncException.FAILED);
        pc.handler = TestPc.reply(200, PAIRED.replace(TOKEN, "a\\r\\nX-Injected: 1"));
        pairingFailsWith(LanSyncException.FAILED);
    }

    @Test
    public void sendsTheTokenAndPassesEveryStatusThrough() throws Exception {
        network.at(A, pc.port());
        paired(A);
        int[] statuses = { 200, 401, 413, 503, 403, 404, 302 };
        for (int status : statuses) {
            pc.handler = TestPc.reply(status, "{\"s\":" + status + "}");
            LanSyncClient.Response response = sync("{\"q\":1}");
            assertEquals(status, response.status);
            assertEquals("{\"s\":" + status + "}", response.body.text());
        }
        // A redirect is not followed, and nothing is repeated.
        assertEquals(statuses.length, pc.connections.get());
        TestPc.Request request = pc.requests.get(0);
        assertEquals("POST /v1/sync HTTP/1.1", request.line);
        assertEquals("Bearer " + TOKEN, request.headers.get("authorization"));
        assertEquals("7", request.headers.get("content-length"));
        assertNull(request.headers.get("transfer-encoding"));
        assertNotNull(store.load());
    }

    @Test
    public void worksWithTls12AndTls13() throws Exception {
        for (String protocol : new String[] { "TLSv1.2", "TLSv1.3" }) {
            try (TestPc only = new TestPc(identity, protocol)) {
                network.at(A, only.port());
                paired(A);
                assertEquals(200, sync("{}").status);
                assertEquals(protocol, only.requests.get(0).protocol);
            }
        }
    }

    @Test
    public void sendsNothingToAnotherCertificate() throws Exception {
        for (String protocol : new String[] { "TLSv1.2", "TLSv1.3" }) {
            try (TestPc wrong = new TestPc(stranger, protocol)) {
                network.at(A, wrong.port());
                paired(A);
                failsWith(LanSyncException.WRONG_CERTIFICATE, "{\"secret\":1}");
                pairingFailsWithoutClearing();
                wrong.settle();
                assertEquals(2, wrong.connections.get());
                assertEquals(0, wrong.received.get());
                assertTrue(wrong.requests.isEmpty());
            }
        }
    }

    private void pairingFailsWithoutClearing() throws Exception {
        try {
            client.pair(pairingText(pc.port(), A), "Example phone", new Cancel());
            fail();
        } catch (LanSyncException e) {
            assertEquals(LanSyncException.WRONG_CERTIFICATE, e.code);
        }
    }

    @Test
    public void triesTheNextAddressAndRemembersTheGoodOne() throws Exception {
        network.at(A, FakeNetwork.SILENT).at(B, other.port()).at(C, pc.port());
        paired(A, B, "192.168.1.99", C);
        assertEquals(200, sync("{}").status);
        assertEquals(Arrays.asList(A, B, "192.168.1.99", C), network.attempts);
        assertEquals(Integer.valueOf(timeouts.connectEach), network.connectTimeouts.get(0));
        other.settle();
        assertEquals(0, other.received.get());
        assertEquals(C, store.load().lastAddress);
        assertEquals(0, searches.get());
        network.attempts.clear();
        assertEquals(200, sync("{}").status);
        assertEquals(Collections.singletonList(C), network.attempts);
    }

    @Test
    public void searchesTheNetworkOnlyAfterKnownAddressesFail() throws Exception {
        network.at(B, pc.port());
        paired(A);
        discovered.add(new LanSyncClient.Endpoint("203.0.113.5", pc.port()));
        discovered.add(new LanSyncClient.Endpoint(A, pc.port()));
        discovered.add(new LanSyncClient.Endpoint(B, pc.port()));
        assertEquals(200, sync("{}").status);
        // The public address is never tried, and the known one not twice.
        assertEquals(Arrays.asList(A, B), network.attempts);
        assertEquals(1, searches.get());
        assertEquals(B, store.load().lastAddress);
    }

    @Test
    public void reportsUnreachableAndNotPaired() throws Exception {
        failsWith(LanSyncException.NOT_PAIRED, "{}");
        paired(A, B);
        failsWith(LanSyncException.UNREACHABLE, "{}");
        assertEquals(1, searches.get());
    }

    @Test
    public void fallsBackToTheSecondNetworkWhenTheFirstRefuses() throws Exception {
        FakeNetwork refusing = new FakeNetwork();
        routes.add(0, refusing);
        network.at(A, pc.port());
        paired(A);
        assertEquals(200, sync("{}").status);
        assertEquals(1, refusing.attempts.size());
        // A network that cannot even bind the socket counts the same.
        routes.set(0, () -> {
            throw new java.io.IOException("EPERM");
        });
        assertEquals(200, sync("{}").status);
    }

    @Test
    public void neverRepeatsARequestOnceSent() throws Exception {
        network.at(A, pc.port()).at(B, pc.port());
        paired(A, B);
        pc.handler = (request, out) -> {};
        failsWith(LanSyncException.FAILED, "{}");
        assertEquals(1, pc.connections.get());
        pc.handler = (request, out) -> TestPc.write(out, "HTTP/1.1 200 X\r\nContent-Length: 10\r\n\r\nabc");
        failsWith(LanSyncException.FAILED, "{}");
        // Without a length a cut-off answer could not be told from a whole one.
        pc.handler = (request, out) -> TestPc.write(out, "HTTP/1.1 200 X\r\n\r\nabc");
        failsWith(LanSyncException.FAILED, "{}");
        assertEquals(3, pc.connections.get());
    }

    @Test
    public void readsAnEarlyRefusalOfALargeBody() throws Exception {
        network.at(A, pc.port());
        paired(A);
        pc.readBody = false;
        pc.handler = (request, out) -> {
            TestPc.reply(413, "{\"error\":\"too-large\"}").handle(request, out);
            Thread.sleep(3_000);
        };
        timeouts.stall = 500;
        LanSyncClient.Response response = sync(new String(new char[20_000_000]).replace('\0', 'x'));
        // Depending on timing the refusal is read, or the stalled upload is given up.
        assertEquals(413, response.status);
    }

    @Test
    public void givesUpOnASilentAnswer() throws Exception {
        network.at(A, pc.port());
        paired(A);
        timeouts.answer = 500;
        pc.handler = (request, out) -> Thread.sleep(3_000);
        long start = System.nanoTime();
        failsWith(LanSyncException.TIMEOUT, "{}");
        assertTrue(System.nanoTime() - start < 2_500_000_000L);
        // Stopping in the middle of an answer is a timeout too.
        timeouts.stall = 500;
        pc.handler = (request, out) -> {
            TestPc.write(out, "HTTP/1.1 200 X\r\nContent-Length: 10\r\n\r\nabc");
            Thread.sleep(3_000);
        };
        failsWith(LanSyncException.TIMEOUT, "{}");
        assertEquals(2, pc.connections.get());
    }

    @Test
    public void givesUpOnAStalledUpload() throws Exception {
        network.at(A, pc.port());
        paired(A);
        pc.readBody = false;
        pc.handler = (request, out) -> Thread.sleep(5_000);
        timeouts.stall = 500;
        timeouts.answer = 500;
        long start = System.nanoTime();
        failsWith(LanSyncException.TIMEOUT, new String(new char[40_000_000]).replace('\0', 'x'));
        assertTrue(System.nanoTime() - start < 4_000_000_000L);
    }

    @Test
    public void cancelStopsAWaitingRequestPromptly() throws Exception {
        network.at(A, pc.port());
        paired(A);
        pc.handler = (request, out) -> Thread.sleep(5_000);
        Cancel cancel = new Cancel();
        new Thread(() -> {
            try {
                Thread.sleep(500);
            } catch (InterruptedException ignored) {
                return;
            }
            cancel.cancel();
        })
            .start();
        long start = System.nanoTime();
        try {
            client.sync(Body.of("{}"), cancel);
            fail();
        } catch (LanSyncException e) {
            assertEquals(LanSyncException.FAILED, e.code);
            assertEquals("Cancelled", e.getMessage());
        }
        assertTrue(System.nanoTime() - start < 3_000_000_000L);
    }

    @Test
    public void aCancelledRequestConnectsNowhere() throws Exception {
        network.at(A, pc.port());
        paired(A);
        Cancel cancel = new Cancel();
        cancel.cancel();
        try {
            client.sync(Body.of("{}"), cancel);
            fail();
        } catch (LanSyncException e) {
            assertEquals("Cancelled", e.getMessage());
        }
        assertEquals(0, pc.connections.get());
        assertEquals(0, searches.get());
    }

    @Test
    public void refusesAnAnswerOverTheLimit() throws Exception {
        network.at(A, pc.port());
        paired(A);
        pc.handler = (request, out) -> {
            TestPc.write(out, "HTTP/1.1 200 X\r\nContent-Length: " + (HttpExchange.MAX_ANSWER + 1) + "\r\n\r\n");
            Thread.sleep(3_000);
        };
        timeouts.stall = 2_000;
        failsWith(LanSyncException.FAILED, "{}");
        // Without an announced total the limit counts what arrives.
        pc.handler = (request, out) -> {
            TestPc.write(out, "HTTP/1.1 200 X\r\nTransfer-Encoding: chunked\r\n\r\n");
            byte[] megabyte = new byte[1024 * 1024];
            for (int i = 0; i <= HttpExchange.MAX_ANSWER / megabyte.length; i++) {
                TestPc.write(out, "100000\r\n");
                out.write(megabyte);
                TestPc.write(out, "\r\n");
            }
            TestPc.write(out, "0\r\n\r\n");
        };
        failsWith(LanSyncException.FAILED, "{}");
    }

    @Test
    public void keepsTwentyMegabytesOfUnicodeIntact() throws Exception {
        network.at(A, pc.port());
        paired(A);
        String unit = "a\u00e9\u20ac\ud83d\ude00\u4e2d\n";
        StringBuilder builder = new StringBuilder();
        while (builder.length() < 10_000_000) {
            builder.append(unit);
        }
        String text = builder.toString();
        byte[] expected = text.getBytes(StandardCharsets.UTF_8);
        assertTrue(expected.length > 20_000_000);
        // Uploaded in pieces, as the web view does.
        Body body = new Body();
        for (int from = 0; from < text.length(); ) {
            int to = Math.min(from + 500_000, text.length());
            if (to < text.length() && Character.isHighSurrogate(text.charAt(to - 1))) {
                to--;
            }
            body.append(text.substring(from, to));
            from = to;
        }
        pc.handler = (request, out) -> {
            TestPc.write(out, "HTTP/1.1 200 X\r\nTransfer-Encoding: chunked\r\n\r\n");
            for (int from = 0; from < request.body.length; from += 300_001) {
                int part = Math.min(300_001, request.body.length - from);
                TestPc.write(out, Integer.toHexString(part) + "\r\n");
                out.write(request.body, from, part);
                TestPc.write(out, "\r\n");
            }
            TestPc.write(out, "0\r\n\r\n");
        };
        LanSyncClient.Response response = client.sync(body, new Cancel());
        assertArrayEquals(expected, pc.requests.get(0).body);
        // Read back in pieces, as the web view does.
        StringBuilder answer = new StringBuilder();
        for (int from = 0; from < response.body.length(); ) {
            int to = response.body.cut(from, 512 * 1024);
            answer.append(response.body.text(from, to));
            from = to;
        }
        assertEquals(text, answer.toString());
        assertEquals(text, response.body.text());
    }

    @Test
    public void aLostKeyOrDamagedFileMeansNotPaired() throws Exception {
        paired(A);
        assertNotNull(store.load());
        keys.key = null;
        assertNull(store.load());
        failsWith(LanSyncException.NOT_PAIRED, "{}");
        keys.create();
        assertNull(store.load());
        paired(A);
        File file = new File(folder.getRoot(), "pairing");
        byte[] bytes = Files.readAllBytes(file.toPath());
        bytes[20] ^= 1;
        Files.write(file.toPath(), bytes);
        assertNull(store.load());
        store.clear();
        assertFalse(file.exists());
        assertNull(keys.key);
    }

    @Test
    public void unpairingWhileARequestRunsStaysUnpaired() throws Exception {
        network.at(A, pc.port());
        paired(A);
        pc.handler = (request, out) -> {
            store.clear();
            TestPc.reply(200, "{}").handle(request, out);
        };
        assertEquals(200, sync("{}").status);
        assertNull(store.load());
    }
}
