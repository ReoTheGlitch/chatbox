package org.chatboxce.lan.sync;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.os.Build;
import java.net.InetAddress;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/** Asks the network over mDNS where the PC with this ID is. Gives up after a few seconds. */
final class NsdFinder implements LanSyncClient.Finder {

    private static final String TYPE = "_cbsync._tcp";
    private static final long LIMIT_MS = 4_000;

    private final Context context;

    NsdFinder(Context context) {
        this.context = context;
    }

    @Override
    public List<LanSyncClient.Endpoint> find(String hostId, Cancel cancel) {
        List<LanSyncClient.Endpoint> found = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch done = new CountDownLatch(1);
        AtomicBoolean resolving = new AtomicBoolean();
        NsdManager manager = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
        if (manager == null) {
            return found;
        }
        NsdManager.ResolveListener resolve = new NsdManager.ResolveListener() {
            @Override
            public void onResolveFailed(NsdServiceInfo service, int error) {
                done.countDown();
            }

            @Override
            public void onServiceResolved(NsdServiceInfo service) {
                for (InetAddress address : addresses(service)) {
                    String host = address.getHostAddress();
                    if (Addresses.isLocalIpv4(host)) {
                        found.add(new LanSyncClient.Endpoint(host, service.getPort()));
                    }
                }
                done.countDown();
            }
        };
        NsdManager.DiscoveryListener discovery = new NsdManager.DiscoveryListener() {
            @Override
            public void onServiceFound(NsdServiceInfo service) {
                // Only one resolve may run at a time, and only our PC is of interest.
                if (hostId.equals(service.getServiceName()) && resolving.compareAndSet(false, true)) {
                    try {
                        resolveService(manager, service, resolve);
                    } catch (RuntimeException e) {
                        done.countDown();
                    }
                }
            }

            @Override
            public void onStartDiscoveryFailed(String type, int error) {
                done.countDown();
            }

            @Override
            public void onStopDiscoveryFailed(String type, int error) {}

            @Override
            public void onDiscoveryStarted(String type) {}

            @Override
            public void onDiscoveryStopped(String type) {}

            @Override
            public void onServiceLost(NsdServiceInfo service) {}
        };
        try {
            manager.discoverServices(TYPE, NsdManager.PROTOCOL_DNS_SD, discovery);
        } catch (RuntimeException e) {
            return found;
        }
        try {
            long end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(LIMIT_MS);
            while (!cancel.isCancelled() && System.nanoTime() < end) {
                if (done.await(100, TimeUnit.MILLISECONDS)) {
                    break;
                }
            }
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            try {
                manager.stopServiceDiscovery(discovery);
            } catch (RuntimeException ignored) {
                // It never started.
            }
        }
        synchronized (found) {
            return new ArrayList<>(found);
        }
    }

    @SuppressWarnings("deprecation") // The replacement needs Android 14.
    private static void resolveService(NsdManager manager, NsdServiceInfo service, NsdManager.ResolveListener listener) {
        manager.resolveService(service, listener);
    }

    @SuppressWarnings("deprecation")
    private static List<InetAddress> addresses(NsdServiceInfo service) {
        if (Build.VERSION.SDK_INT >= 34) {
            return service.getHostAddresses();
        }
        InetAddress host = service.getHost();
        return host == null ? Collections.emptyList() : Collections.singletonList(host);
    }
}
