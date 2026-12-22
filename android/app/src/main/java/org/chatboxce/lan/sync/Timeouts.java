package org.chatboxce.lan.sync;

/** All in milliseconds. */
public final class Timeouts {

    public int connectSingle = 8_000;
    /** Per address when there are several to try. */
    public int connectEach = 3_000;
    public int handshake = 10_000;
    /** Longest pause while sending the request or receiving the answer. */
    public int stall = 60_000;
    /** From the end of the request to the start of the answer. */
    public int answer = 5 * 60_000;
}
