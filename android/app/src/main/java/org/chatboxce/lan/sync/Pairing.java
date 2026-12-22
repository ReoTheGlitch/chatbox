package org.chatboxce.lan.sync;

import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/** What the phone keeps about its PC. Holds the token: stored only through {@link CredentialStore}. */
public final class Pairing {

    public final String hostId;
    public final String hostName;
    public final List<String> hosts;
    public final int port;
    public final byte[] pin;
    public final String token;
    /** The last address that answered, or null. */
    public final String lastAddress;

    public Pairing(String hostId, String hostName, List<String> hosts, int port, byte[] pin, String token, String lastAddress) {
        this.hostId = hostId;
        this.hostName = hostName;
        this.hosts = hosts;
        this.port = port;
        this.pin = pin;
        this.token = token;
        this.lastAddress = lastAddress;
    }

    Pairing reachedAt(String address, int reachedPort) {
        return new Pairing(hostId, hostName, hosts, reachedPort, pin, token, address);
    }

    String toJson() throws JSONException {
        return new JSONObject()
            .put("hostId", hostId)
            .put("hostName", hostName)
            .put("hosts", new JSONArray(hosts))
            .put("port", port)
            .put("pin", Base64Url.encode(pin))
            .put("token", token)
            .put("lastAddress", lastAddress == null ? "" : lastAddress)
            .toString();
    }

    static Pairing fromJson(String text) throws JSONException {
        JSONObject json = new JSONObject(text);
        JSONArray array = json.getJSONArray("hosts");
        List<String> hosts = new ArrayList<>();
        for (int i = 0; i < array.length(); i++) {
            hosts.add(array.getString(i));
        }
        byte[] pin = Base64Url.decode(json.getString("pin"));
        if (pin == null) {
            throw new JSONException("pin");
        }
        String last = json.getString("lastAddress");
        return new Pairing(
            json.getString("hostId"),
            json.getString("hostName"),
            hosts,
            json.getInt("port"),
            pin,
            json.getString("token"),
            last.isEmpty() ? null : last
        );
    }
}
