package org.chatboxce.lan.sync;

import java.io.IOException;
import java.net.ConnectException;
import java.net.InetSocketAddress;
import java.net.Proxy;
import java.net.Socket;
import java.net.SocketAddress;
import java.net.SocketTimeoutException;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Private addresses for tests: each is connected to a port on this computer, refused (the default) or left
 * unanswered. The production code only ever sees private addresses.
 */
final class FakeNetwork implements Route {

    static final int SILENT = -1;

    private final Map<String, Integer> ports = new HashMap<>();
    final List<String> attempts = new CopyOnWriteArrayList<>();
    final List<Integer> connectTimeouts = new CopyOnWriteArrayList<>();

    FakeNetwork at(String host, int port) {
        ports.put(host, port);
        return this;
    }

    @Override
    public Socket open() {
        return new Socket(Proxy.NO_PROXY) {
            @Override
            public void connect(SocketAddress endpoint, int timeout) throws IOException {
                String host = ((InetSocketAddress) endpoint).getAddress().getHostAddress();
                attempts.add(host);
                connectTimeouts.add(timeout);
                Integer port = ports.get(host);
                if (port == null) {
                    throw new ConnectException("refused");
                }
                if (port == SILENT) {
                    throw new SocketTimeoutException("silent");
                }
                super.connect(new InetSocketAddress("127.0.0.1", port), timeout);
            }
        };
    }
}
