package org.chatboxce.lan.sync;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import java.io.IOException;
import java.net.Socket;
import java.util.ArrayList;
import java.util.List;

/**
 * The PC is on the local network, so sockets are bound to Wi-Fi (or Ethernet). Unbound they would follow the
 * default network, which is mobile data when the Wi-Fi has no internet, or a VPN that cannot reach the home
 * network. The default network stays as the second choice: a VPN may forbid going around it, and a phone
 * that is itself the hotspot has no Wi-Fi network to bind to.
 */
final class WifiRoutes implements LanSyncClient.Routes {

    private final Context context;

    WifiRoutes(Context context) {
        this.context = context;
    }

    @Override
    public List<Route> routes() {
        List<Route> routes = new ArrayList<>();
        Network network = localNetwork();
        if (network != null) {
            routes.add(() -> bound(network));
        }
        routes.add(Route.DIRECT);
        return routes;
    }

    private static Socket bound(Network network) throws IOException {
        Socket socket = Route.DIRECT.open();
        try {
            network.bindSocket(socket);
        } catch (IOException e) {
            socket.close();
            throw e;
        }
        return socket;
    }

    @SuppressWarnings("deprecation") // getAllNetworks: a network callback would be more code for the same answer.
    private Network localNetwork() {
        try {
            ConnectivityManager manager = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            for (Network network : manager.getAllNetworks()) {
                NetworkCapabilities is = manager.getNetworkCapabilities(network);
                if (
                    is != null &&
                    !is.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                    (is.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) || is.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET))
                ) {
                    return network;
                }
            }
        } catch (RuntimeException ignored) {
            // Use the default network.
        }
        return null;
    }
}
