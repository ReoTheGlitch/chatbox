package org.chatboxce.lan.sync;

import java.security.GeneralSecurityException;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

/** Stands in for the Android Keystore. */
final class MemoryKeys implements CredentialStore.Keys {

    SecretKey key;

    @Override
    public SecretKey existing() {
        return key;
    }

    @Override
    public SecretKey create() throws GeneralSecurityException {
        KeyGenerator generator = KeyGenerator.getInstance("AES");
        generator.init(256);
        key = generator.generateKey();
        return key;
    }

    @Override
    public void delete() {
        key = null;
    }
}
