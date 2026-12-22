package org.chatboxce.lan.sync;

import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.X509TrustManager;

/**
 * Accepts exactly one server certificate, by the SHA-256 of its DER form. Name, issuer and dates are ignored.
 * It runs inside the TLS handshake, so nothing is sent to any other server. Used only by sync connections.
 */
// noinspection CustomX509TrustManager
final class PinTrustManager implements X509TrustManager {

    private final byte[] pin;
    private boolean rejected;

    PinTrustManager(byte[] pin) {
        this.pin = pin.clone();
    }

    /** Whether a handshake failed because the server showed another certificate. */
    boolean rejected() {
        return rejected;
    }

    @Override
    public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
        try {
            if (chain != null && chain.length > 0) {
                byte[] actual = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                if (MessageDigest.isEqual(actual, pin)) {
                    return;
                }
            }
        } catch (NoSuchAlgorithmException e) {
            throw new CertificateException("SHA-256 is not available");
        }
        rejected = true;
        throw new CertificateException("The certificate is not the paired one");
    }

    @Override
    public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
        throw new CertificateException("Client certificates are not used");
    }

    @Override
    public X509Certificate[] getAcceptedIssuers() {
        return new X509Certificate[0];
    }
}
