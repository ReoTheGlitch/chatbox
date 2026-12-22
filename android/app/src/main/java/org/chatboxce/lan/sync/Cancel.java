package org.chatboxce.lan.sync;

import java.io.IOException;
import java.net.Socket;

/** Stops one operation from any thread by breaking its connection. */
public final class Cancel {

    private Socket socket;
    private boolean cancelled;

    public synchronized boolean isCancelled() {
        return cancelled;
    }

    public void cancel() {
        Socket open;
        synchronized (this) {
            cancelled = true;
            open = socket;
        }
        abort(open);
    }

    synchronized void attach(Socket next) throws LanSyncException {
        check();
        socket = next;
    }

    synchronized void check() throws LanSyncException {
        if (cancelled) {
            throw new LanSyncException(LanSyncException.FAILED, "Cancelled");
        }
    }

    /** Shutting down wakes a thread that is blocked reading or writing; closing alone may not on Android. */
    static void abort(Socket socket) {
        if (socket == null) {
            return;
        }
        try {
            socket.shutdownInput();
        } catch (IOException ignored) {
            // Not connected yet.
        }
        try {
            socket.shutdownOutput();
        } catch (IOException ignored) {
            // Not connected yet.
        }
        try {
            socket.close();
        } catch (IOException ignored) {
            // Already closed.
        }
    }
}
