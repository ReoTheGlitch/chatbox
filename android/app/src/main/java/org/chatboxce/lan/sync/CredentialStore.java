package org.chatboxce.lan.sync;

import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONException;

/**
 * The pairing in one AES-GCM encrypted file in app-private storage. Anything unreadable, including a lost key,
 * means "not paired".
 */
public final class CredentialStore {

    public interface Keys {
        /** The existing key, or null. */
        SecretKey existing() throws GeneralSecurityException, IOException;

        SecretKey create() throws GeneralSecurityException, IOException;

        void delete() throws GeneralSecurityException, IOException;
    }

    private static final int IV = 12;
    private static final int MAX_FILE = 16 * 1024;

    private final File file;
    private final Keys keys;

    public CredentialStore(File file, Keys keys) {
        this.file = file;
        this.keys = keys;
    }

    public synchronized Pairing load() {
        if (!file.isFile() || file.length() <= IV || file.length() > MAX_FILE) {
            return null;
        }
        try (DataInputStream in = new DataInputStream(new FileInputStream(file))) {
            byte[] sealed = new byte[(int) file.length()];
            in.readFully(sealed);
            SecretKey key = keys.existing();
            if (key == null) {
                return null;
            }
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(128, sealed, 0, IV));
            byte[] plain = cipher.doFinal(sealed, IV, sealed.length - IV);
            return Pairing.fromJson(new String(plain, StandardCharsets.UTF_8));
        } catch (IOException | GeneralSecurityException | JSONException | RuntimeException e) {
            // Keystore failures also arrive as runtime exceptions on some devices.
            return null;
        }
    }

    public synchronized void save(Pairing pairing) throws LanSyncException {
        try {
            byte[] plain = pairing.toJson().getBytes(StandardCharsets.UTF_8);
            byte[] sealed;
            try {
                SecretKey key = keys.existing();
                sealed = seal(key != null ? key : keys.create(), plain);
            } catch (GeneralSecurityException | RuntimeException e) {
                // A damaged key: replace it.
                keys.delete();
                sealed = seal(keys.create(), plain);
            }
            File next = new File(file.getPath() + ".new");
            try (FileOutputStream out = new FileOutputStream(next)) {
                out.write(sealed);
                out.getFD().sync();
            }
            if (!next.renameTo(file)) {
                throw new IOException("rename");
            }
        } catch (IOException | GeneralSecurityException | JSONException | RuntimeException e) {
            throw new LanSyncException(LanSyncException.FAILED, "The pairing could not be saved");
        }
    }

    /** Remembers where the PC answered, unless it was unpaired or paired again meanwhile. */
    synchronized void reached(Pairing used, String address, int port) {
        Pairing current = load();
        boolean same =
            current != null &&
            MessageDigest.isEqual(current.token.getBytes(StandardCharsets.UTF_8), used.token.getBytes(StandardCharsets.UTF_8));
        if (same && (!address.equals(current.lastAddress) || port != current.port)) {
            try {
                save(current.reachedAt(address, port));
            } catch (LanSyncException ignored) {
                // Only a shortcut for next time.
            }
        }
    }

    public synchronized void clear() {
        // Deleting the file alone is enough to be unpaired; the key goes too.
        file.delete();
        try {
            keys.delete();
        } catch (IOException | GeneralSecurityException | RuntimeException ignored) {
            // A leftover key protects nothing.
        }
    }

    private static byte[] seal(SecretKey key, byte[] plain) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        // No IV is passed in: Android Keystore insists on choosing it.
        cipher.init(Cipher.ENCRYPT_MODE, key);
        byte[] iv = cipher.getIV();
        if (iv.length != IV) {
            throw new GeneralSecurityException("Unexpected IV length");
        }
        byte[] data = cipher.doFinal(plain);
        byte[] sealed = new byte[IV + data.length];
        System.arraycopy(iv, 0, sealed, 0, IV);
        System.arraycopy(data, 0, sealed, IV, data.length);
        return sealed;
    }
}
