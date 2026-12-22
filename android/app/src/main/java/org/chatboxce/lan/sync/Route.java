package org.chatboxce.lan.sync;

import java.io.IOException;
import java.net.Proxy;
import java.net.Socket;

/** A way to open a plain socket, for example one bound to the Wi-Fi network. */
public interface Route {
    Socket open() throws IOException;

    /** The default network. Proxy.NO_PROXY also rules out a system-wide SOCKS proxy. */
    Route DIRECT = () -> new Socket(Proxy.NO_PROXY);
}
