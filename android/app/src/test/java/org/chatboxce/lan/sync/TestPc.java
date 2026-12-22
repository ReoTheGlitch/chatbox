package org.chatboxce.lan.sync;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.KeyManagerFactory;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLServerSocket;
import javax.net.ssl.SSLSocket;

/** A local HTTPS server standing in for the PC, with a certificate made while the tests run. */
final class TestPc implements Closeable {

    static final class Identity {

        final SSLContext context;
        final byte[] pin;

        private Identity(SSLContext context, byte[] pin) {
            this.context = context;
            this.pin = pin;
        }

        static Identity generate() throws Exception {
            File directory = Files.createTempDirectory("lan-sync-test").toFile();
            File file = new File(directory, "identity.p12");
            String keytool = new File(System.getProperty("java.home"), "bin/keytool").getPath();
            String password = "test-only";
            Process process = new ProcessBuilder(
                keytool, "-genkeypair", "-keystore", file.getPath(), "-storetype", "PKCS12", "-storepass", password,
                "-alias", "pc", "-keyalg", "EC", "-groupname", "secp256r1", "-sigalg", "SHA256withECDSA",
                "-dname", "CN=test", "-validity", "2"
            )
                .redirectErrorStream(true)
                .start();
            byte[] discard = new byte[4096];
            while (process.getInputStream().read(discard) >= 0) {
                // Wait for keytool.
            }
            if (process.waitFor() != 0) {
                throw new IOException("keytool failed");
            }
            KeyStore store = KeyStore.getInstance("PKCS12");
            try (InputStream in = new FileInputStream(file)) {
                store.load(in, password.toCharArray());
            }
            file.delete();
            directory.delete();
            KeyManagerFactory keys = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm());
            keys.init(store, password.toCharArray());
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(keys.getKeyManagers(), null, null);
            byte[] pin = MessageDigest.getInstance("SHA-256").digest(store.getCertificate("pc").getEncoded());
            return new Identity(context, pin);
        }
    }

    static final class Request {

        String line;
        final Map<String, String> headers = new HashMap<>();
        byte[] body;
        String protocol;

        String text() {
            return new String(body, StandardCharsets.UTF_8);
        }
    }

    interface Handler {
        void handle(Request request, OutputStream out) throws Exception;
    }

    static Handler reply(int status, String body) {
        return (request, out) -> {
            byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
            write(out, "HTTP/1.1 " + status + " X\r\nContent-Length: " + bytes.length + "\r\n\r\n");
            out.write(bytes);
            out.flush();
        };
    }

    static void write(OutputStream out, String text) throws IOException {
        out.write(text.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    final Identity identity;
    volatile Handler handler = reply(200, "{}");
    /** Whether the server reads the request body before the handler runs. */
    volatile boolean readBody = true;
    final AtomicInteger connections = new AtomicInteger();
    /** Decrypted bytes received from any client. */
    final AtomicInteger received = new AtomicInteger();
    final List<Request> requests = new CopyOnWriteArrayList<>();
    private final SSLServerSocket server;
    private final List<Socket> open = new ArrayList<>();
    private final List<Thread> threads = new CopyOnWriteArrayList<>();

    TestPc(Identity identity, String... protocols) throws IOException {
        this.identity = identity;
        server = (SSLServerSocket) identity.context.getServerSocketFactory().createServerSocket(0, 50, InetAddress.getByName("127.0.0.1"));
        if (protocols.length > 0) {
            server.setEnabledProtocols(protocols);
        }
        Thread accept = new Thread(() -> {
            while (!server.isClosed()) {
                try {
                    SSLSocket socket = (SSLSocket) server.accept();
                    synchronized (open) {
                        open.add(socket);
                    }
                    connections.incrementAndGet();
                    Thread thread = new Thread(() -> serve(socket));
                    threads.add(thread);
                    thread.start();
                } catch (IOException e) {
                    return;
                }
            }
        });
        accept.start();
    }

    int port() {
        return server.getLocalPort();
    }

    /** Waits until connections that clients have given up on are processed. */
    void settle() throws InterruptedException {
        Thread.sleep(100);
        for (Thread thread : threads) {
            thread.join(5_000);
        }
    }

    private void serve(SSLSocket socket) {
        try (SSLSocket s = socket) {
            InputStream in = new BufferedInputStream(s.getInputStream(), 64 * 1024);
            OutputStream out = s.getOutputStream();
            Request request = new Request();
            request.line = line(in);
            String header;
            while (!(header = line(in)).isEmpty()) {
                int colon = header.indexOf(':');
                request.headers.put(header.substring(0, colon).toLowerCase(Locale.ROOT), header.substring(colon + 1).trim());
            }
            request.protocol = s.getSession().getProtocol();
            requests.add(request);
            if (readBody) {
                int length = Integer.parseInt(request.headers.get("content-length"));
                ByteArrayOutputStream body = new ByteArrayOutputStream(length);
                byte[] buffer = new byte[64 * 1024];
                while (body.size() < length) {
                    int read = in.read(buffer, 0, Math.min(buffer.length, length - body.size()));
                    if (read < 0) {
                        return;
                    }
                    received.addAndGet(read);
                    body.write(buffer, 0, read);
                }
                request.body = body.toByteArray();
            }
            handler.handle(request, out);
        } catch (Exception ignored) {
            // The client went away.
        }
    }

    private String line(InputStream in) throws IOException {
        StringBuilder line = new StringBuilder();
        int next;
        while ((next = in.read()) != '\n') {
            if (next < 0) {
                throw new IOException("closed");
            }
            received.incrementAndGet();
            if (next != '\r') {
                line.append((char) next);
            }
        }
        return line.toString();
    }

    @Override
    public void close() throws IOException {
        server.close();
        synchronized (open) {
            for (Socket socket : open) {
                socket.close();
            }
        }
    }
}
