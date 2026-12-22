package org.chatboxce.lan.sync;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.ScheduledThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.TrustManager;

/**
 * One POST over a new pinned TLS connection. Written directly on a socket so that there is, by construction,
 * no redirect, proxy, cookie, cache, connection reuse or automatic retry.
 */
final class HttpExchange {

    static final int MAX_ANSWER = 96 * 1024 * 1024;
    private static final int MAX_HEADERS = 16 * 1024;

    static final class Answer {

        final int status;
        final Body body;

        Answer(int status, Body body) {
            this.status = status;
            this.body = body;
        }
    }

    /** Nothing of the request was sent, so another route or address may be tried. */
    static final class NotConnected extends Exception {

        final boolean wrongCertificate;
        /** Failed at once, for example because the chosen network refused the socket. */
        final boolean tryOtherRoute;

        NotConnected(boolean wrongCertificate, boolean tryOtherRoute) {
            this.wrongCertificate = wrongCertificate;
            this.tryOtherRoute = tryOtherRoute;
        }
    }

    /** Breaks the connection when a deadline passes: socket writes have no timeout of their own. */
    private static final class Watchdog {

        private static final ScheduledThreadPoolExecutor TIMER = timer();
        private final ScheduledFuture<?> task;
        private volatile long deadline;
        volatile boolean fired;
        /**
         * While set, a deadline first stops only the sending: a PC that refused the request and stopped reading
         * has already sent its answer, which can then still be read.
         */
        volatile boolean sending;

        Watchdog(Socket socket, int firstLimit) {
            allow(firstLimit);
            task = TIMER.scheduleWithFixedDelay(
                () -> {
                    if (System.nanoTime() - deadline > 0) {
                        fired = true;
                        if (sending) {
                            sending = false;
                            allow(2_000);
                            try {
                                socket.shutdownOutput();
                            } catch (IOException e) {
                                Cancel.abort(socket);
                            }
                        } else {
                            Cancel.abort(socket);
                        }
                    }
                },
                100,
                100,
                TimeUnit.MILLISECONDS
            );
        }

        private static ScheduledThreadPoolExecutor timer() {
            ScheduledThreadPoolExecutor timer = new ScheduledThreadPoolExecutor(1, runnable -> {
                Thread thread = new Thread(runnable, "lan-sync-watchdog");
                thread.setDaemon(true);
                return thread;
            });
            timer.setKeepAliveTime(10, TimeUnit.SECONDS);
            timer.allowCoreThreadTimeOut(true);
            return timer;
        }

        void allow(int millis) {
            deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(millis);
        }

        void stop() {
            task.cancel(false);
        }
    }

    private HttpExchange() {}

    static Answer post(
        Route route,
        String host,
        int port,
        byte[] pin,
        String path,
        String token,
        Body body,
        int connectTimeout,
        Timeouts timeouts,
        Cancel cancel
    ) throws NotConnected, LanSyncException {
        Socket plain = null;
        Watchdog watchdog = null;
        try {
            PinTrustManager trust = new PinTrustManager(pin);
            SSLSocket tls;
            try {
                plain = route.open();
                cancel.attach(plain);
                plain.connect(new InetSocketAddress(Addresses.parse(host), port), connectTimeout);
            } catch (java.net.SocketTimeoutException e) {
                cancel.check();
                throw new NotConnected(false, false);
            } catch (IOException | SecurityException e) {
                cancel.check();
                throw new NotConnected(false, true);
            }
            try {
                // A new context for each connection: a resumed session would skip the certificate check.
                SSLContext context = SSLContext.getInstance("TLS");
                context.init(null, new TrustManager[] { trust }, null);
                tls = (SSLSocket) context.getSocketFactory().createSocket(plain, host, port, true);
                List<String> protocols = new ArrayList<>(Arrays.asList(tls.getSupportedProtocols()));
                protocols.retainAll(Arrays.asList("TLSv1.2", "TLSv1.3"));
                tls.setEnabledProtocols(protocols.toArray(new String[0]));
                watchdog = new Watchdog(plain, timeouts.handshake);
                tls.startHandshake();
                if (watchdog.fired) {
                    throw new IOException("Handshake timed out");
                }
            } catch (IOException | GeneralSecurityException e) {
                cancel.check();
                throw new NotConnected(trust.rejected(), false);
            }

            // From here on request bytes may have reached the PC: no other address, no retry.
            try {
                watchdog.allow(timeouts.stall);
                return send(tls, host, port, path, token, body, timeouts, watchdog);
            } catch (IOException e) {
                cancel.check();
                if (watchdog.fired) {
                    throw new LanSyncException(LanSyncException.TIMEOUT, "The PC did not answer in time");
                }
                throw new LanSyncException(LanSyncException.FAILED, "The connection was lost");
            }
        } finally {
            if (watchdog != null) {
                watchdog.stop();
            }
            // The plain socket only: closing the TLS layer can block while another write is stuck.
            Cancel.abort(plain);
        }
    }

    private static Answer send(
        SSLSocket tls,
        String host,
        int port,
        String path,
        String token,
        Body body,
        Timeouts timeouts,
        Watchdog watchdog
    ) throws IOException, LanSyncException {
        StringBuilder head = new StringBuilder()
            .append("POST ").append(path).append(" HTTP/1.1\r\n")
            .append("Host: ").append(host).append(':').append(port).append("\r\n")
            .append("Content-Type: application/json; charset=utf-8\r\n")
            .append("Content-Length: ").append(body.length()).append("\r\n")
            .append("Connection: close\r\n");
        if (token != null) {
            head.append("Authorization: Bearer ").append(token).append("\r\n");
        }
        head.append("\r\n");

        IOException sendFailure = null;
        watchdog.sending = true;
        try {
            OutputStream out = tls.getOutputStream();
            out.write(head.toString().getBytes(StandardCharsets.US_ASCII));
            body.writeTo(out, () -> watchdog.allow(timeouts.stall));
            out.flush();
        } catch (IOException e) {
            // The PC may have refused early (too large, unpaired): its answer can still be readable.
            sendFailure = e;
        }
        watchdog.sending = false;
        watchdog.allow(sendFailure == null ? timeouts.answer : timeouts.stall);
        try {
            return read(new BufferedInputStream(tls.getInputStream(), 16 * 1024), timeouts, watchdog);
        } catch (IOException e) {
            throw sendFailure != null ? sendFailure : e;
        }
    }

    private static Answer read(InputStream in, Timeouts timeouts, Watchdog watchdog) throws IOException, LanSyncException {
        int status;
        long length;
        boolean chunked;
        do {
            int[] budget = { MAX_HEADERS };
            String line = line(in, budget);
            watchdog.allow(timeouts.stall);
            if (!line.matches("HTTP/1\\.[01] [1-5][0-9][0-9]( .*)?")) {
                throw invalid();
            }
            status = Integer.parseInt(line.substring(9, 12));
            length = -1;
            chunked = false;
            while (!(line = line(in, budget)).isEmpty()) {
                int colon = line.indexOf(':');
                if (colon < 0) {
                    throw invalid();
                }
                String name = line.substring(0, colon).trim().toLowerCase(Locale.ROOT);
                String value = line.substring(colon + 1).trim();
                if (name.equals("content-length")) {
                    if (length >= 0 || !value.matches("[0-9]{1,12}")) {
                        throw invalid();
                    }
                    length = Long.parseLong(value);
                } else if (name.equals("transfer-encoding")) {
                    if (!value.equalsIgnoreCase("chunked")) {
                        throw invalid();
                    }
                    chunked = true;
                }
            }
        } while (status < 200);

        Body body = new Body();
        byte[] buffer = new byte[64 * 1024];
        if (chunked) {
            while (true) {
                int[] budget = { 1024 };
                String size = line(in, budget).split(";", 2)[0].trim();
                if (!size.matches("[0-9A-Fa-f]{1,8}")) {
                    throw invalid();
                }
                long chunk = Long.parseLong(size, 16);
                if (chunk == 0) {
                    break;
                }
                copy(in, body, buffer, chunk, timeouts, watchdog);
                if (!line(in, budget).isEmpty()) {
                    throw invalid();
                }
            }
        } else if (length >= 0) {
            copy(in, body, buffer, length, timeouts, watchdog);
        } else {
            // Without a length a cut-off answer would look complete.
            throw invalid();
        }
        return new Answer(status, body);
    }

    private static void copy(InputStream in, Body body, byte[] buffer, long count, Timeouts timeouts, Watchdog watchdog)
        throws IOException, LanSyncException {
        if (count > MAX_ANSWER - body.length()) {
            throw new LanSyncException(LanSyncException.FAILED, "The answer is too large");
        }
        while (count > 0) {
            int read = in.read(buffer, 0, (int) Math.min(buffer.length, count));
            if (read < 0) {
                throw new IOException("Answer cut off");
            }
            body.append(buffer, read);
            count -= read;
            watchdog.allow(timeouts.stall);
        }
    }

    private static String line(InputStream in, int[] budget) throws IOException, LanSyncException {
        StringBuilder line = new StringBuilder();
        while (true) {
            int next = in.read();
            if (next < 0) {
                throw new IOException("Answer cut off");
            }
            if (--budget[0] < 0) {
                throw invalid();
            }
            if (next == '\n') {
                int end = line.length();
                if (end > 0 && line.charAt(end - 1) == '\r') {
                    line.setLength(end - 1);
                }
                return line.toString();
            }
            line.append((char) next);
        }
    }

    private static LanSyncException invalid() {
        return new LanSyncException(LanSyncException.FAILED, "The answer is not understood");
    }
}
