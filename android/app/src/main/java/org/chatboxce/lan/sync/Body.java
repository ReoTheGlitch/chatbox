package org.chatboxce.lan.sync;

import java.io.IOException;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * UTF-8 bytes held in small segments, so tens of MB never need one large block of memory or a second copy
 * while growing.
 */
public final class Body {

    private static final int SEGMENT = 64 * 1024;

    private final List<byte[]> segments = new ArrayList<>();
    private int length;

    public static Body of(String text) {
        Body body = new Body();
        body.append(text);
        return body;
    }

    public int length() {
        return length;
    }

    /** The text must not end between the two halves of a character outside the basic plane. */
    public void append(String text) {
        byte[] bytes = text.getBytes(StandardCharsets.UTF_8);
        append(bytes, bytes.length);
    }

    void append(byte[] bytes, int count) {
        int from = 0;
        while (from < count) {
            int used = length % SEGMENT;
            if (used == 0) {
                segments.add(new byte[SEGMENT]);
            }
            int part = Math.min(SEGMENT - used, count - from);
            System.arraycopy(bytes, from, segments.get(segments.size() - 1), used, part);
            from += part;
            length += part;
        }
    }

    interface Progress {
        void moved();
    }

    void writeTo(OutputStream out, Progress progress) throws IOException {
        int left = length;
        for (byte[] segment : segments) {
            int part = Math.min(left, SEGMENT);
            out.write(segment, 0, part);
            left -= part;
            progress.moved();
        }
    }

    private byte at(int index) {
        return segments.get(index / SEGMENT)[index % SEGMENT];
    }

    /** Where a piece of at most {@code max} bytes starting at {@code from} ends without splitting a character. */
    public int cut(int from, int max) {
        if (length - from <= max) {
            return length;
        }
        int end = from + max;
        for (int back = 0; back < 3 && end > from + 1 && (at(end) & 0xc0) == 0x80; back++) {
            end--;
        }
        return end;
    }

    public String text(int from, int to) {
        byte[] bytes = new byte[to - from];
        int done = 0;
        while (done < bytes.length) {
            int position = from + done;
            int part = Math.min(SEGMENT - position % SEGMENT, bytes.length - done);
            System.arraycopy(segments.get(position / SEGMENT), position % SEGMENT, bytes, done, part);
            done += part;
        }
        return new String(bytes, StandardCharsets.UTF_8);
    }

    public String text() {
        return text(0, length);
    }
}
