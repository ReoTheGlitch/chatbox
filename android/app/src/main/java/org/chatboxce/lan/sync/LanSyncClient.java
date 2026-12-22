package org.chatboxce.lan.sync;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/** Pairing and requests, including which address and network are tried in what order. */
public final class LanSyncClient {

    public static final class Endpoint {

        public final String host;
        public final int port;

        public Endpoint(String host, int port) {
            this.host = host;
            this.port = port;
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof Endpoint && ((Endpoint) other).host.equals(host) && ((Endpoint) other).port == port;
        }

        @Override
        public int hashCode() {
            return host.hashCode() * 31 + port;
        }
    }

    /** Looks for the PC on the network. Only a hint: the pin decides whether it is the PC. */
    public interface Finder {
        List<Endpoint> find(String hostId, Cancel cancel);
    }

    /** The networks to use, preferred first. Never empty. */
    public interface Routes {
        List<Route> routes();
    }

    public static final class Response {

        public final int status;
        public final Body body;

        Response(int status, Body body) {
            this.status = status;
            this.body = body;
        }
    }

    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]{16,128}");
    private static final int MAX_DEVICE_NAME = 64;

    private final CredentialStore store;
    private final Routes routes;
    private final Finder finder;
    private final Timeouts timeouts;

    public LanSyncClient(CredentialStore store, Routes routes, Finder finder, Timeouts timeouts) {
        this.store = store;
        this.routes = routes;
        this.finder = finder;
        this.timeouts = timeouts;
    }

    public Pairing pair(String text, String deviceName, Cancel cancel) throws LanSyncException {
        PairingText pairing = PairingText.parse(text);
        String name = deviceName == null ? "" : deviceName;
        if (name.length() > MAX_DEVICE_NAME) {
            int end = Character.isHighSurrogate(name.charAt(MAX_DEVICE_NAME - 1)) ? MAX_DEVICE_NAME - 1 : MAX_DEVICE_NAME;
            name = name.substring(0, end);
        }
        String body;
        try {
            body = new JSONObject().put("code", pairing.code).put("deviceName", name).toString();
        } catch (JSONException e) {
            throw new LanSyncException(LanSyncException.FAILED, "Pairing failed");
        }
        Reached reached = send(
            endpoints(null, pairing.hosts, pairing.port),
            pairing.hostId,
            pairing.pin,
            "/v1/pair",
            null,
            Body.of(body),
            cancel
        );
        int status = reached.answer.status;
        if (status == 403) {
            throw new LanSyncException(LanSyncException.BAD_CODE, "The pairing code was not accepted");
        }
        if (status == 410) {
            throw new LanSyncException(LanSyncException.EXPIRED, "The pairing code has expired");
        }
        if (status != 200 || reached.answer.body.length() > 4096) {
            throw new LanSyncException(LanSyncException.FAILED, "Pairing failed");
        }
        try {
            JSONObject answer = new JSONObject(reached.answer.body.text());
            String token = answer.getString("token");
            if (!TOKEN.matcher(token).matches() || !pairing.hostId.equals(answer.getString("hostId"))) {
                throw new LanSyncException(LanSyncException.FAILED, "Pairing failed");
            }
            String hostName = answer.optString("hostName", pairing.name);
            Pairing saved = new Pairing(
                pairing.hostId,
                hostName.length() > 64 ? hostName.substring(0, 64) : hostName,
                pairing.hosts,
                reached.endpoint.port,
                pairing.pin,
                token,
                reached.endpoint.host
            );
            // Unpair or cancel during the request must win.
            synchronized (cancel) {
                cancel.check();
                store.save(saved);
            }
            return saved;
        } catch (JSONException e) {
            throw new LanSyncException(LanSyncException.FAILED, "Pairing failed");
        }
    }

    /** Sends one sync message. The status is passed on, including 401. */
    public Response sync(Body body, Cancel cancel) throws LanSyncException {
        Pairing pairing = store.load();
        if (pairing == null) {
            throw new LanSyncException(LanSyncException.NOT_PAIRED, "Not paired");
        }
        if (body.length() > HttpExchange.MAX_ANSWER) {
            // The same answer the PC would give, without sending 96 MiB first.
            return new Response(413, Body.of("{\"error\":\"too-large\"}"));
        }
        Reached reached = send(
            endpoints(pairing.lastAddress, pairing.hosts, pairing.port),
            pairing.hostId,
            pairing.pin,
            "/v1/sync",
            pairing.token,
            body,
            cancel
        );
        store.reached(pairing, reached.endpoint.host, reached.endpoint.port);
        return new Response(reached.answer.status, reached.answer.body);
    }

    /** The last good address first, then the paired ones. */
    private static List<Endpoint> endpoints(String last, List<String> hosts, int port) {
        Set<String> ordered = new LinkedHashSet<>();
        if (last != null) {
            ordered.add(last);
        }
        ordered.addAll(hosts);
        List<Endpoint> endpoints = new ArrayList<>();
        for (String host : ordered) {
            endpoints.add(new Endpoint(host, port));
        }
        return endpoints;
    }

    private static final class Reached {

        final Endpoint endpoint;
        final HttpExchange.Answer answer;

        Reached(Endpoint endpoint, HttpExchange.Answer answer) {
            this.endpoint = endpoint;
            this.answer = answer;
        }
    }

    private Reached send(List<Endpoint> known, String hostId, byte[] pin, String path, String token, Body body, Cancel cancel)
        throws LanSyncException {
        boolean wrongCertificate = false;
        List<Endpoint> candidates = known;
        for (int pass = 0; pass < 2; pass++) {
            for (Endpoint endpoint : candidates) {
                // Also checked here: stored or discovered addresses must never leave the local network.
                if (!Addresses.isLocalIpv4(endpoint.host)) {
                    continue;
                }
                for (Route route : routes.routes()) {
                    cancel.check();
                    try {
                        int connect = candidates.size() > 1 ? timeouts.connectEach : timeouts.connectSingle;
                        return new Reached(
                            endpoint,
                            HttpExchange.post(route, endpoint.host, endpoint.port, pin, path, token, body, connect, timeouts, cancel)
                        );
                    } catch (HttpExchange.NotConnected e) {
                        wrongCertificate |= e.wrongCertificate;
                        if (!e.tryOtherRoute) {
                            break;
                        }
                    }
                }
            }
            if (pass == 0) {
                cancel.check();
                candidates = new ArrayList<>();
                for (Endpoint found : finder.find(hostId, cancel)) {
                    if (!known.contains(found)) {
                        candidates.add(found);
                    }
                }
            }
        }
        cancel.check();
        if (wrongCertificate) {
            throw new LanSyncException(LanSyncException.WRONG_CERTIFICATE, "Another certificate answered than the paired one");
        }
        throw new LanSyncException(LanSyncException.UNREACHABLE, "The PC could not be reached");
    }
}
