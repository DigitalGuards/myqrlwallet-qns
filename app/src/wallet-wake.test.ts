import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface FakeState {
  connected: boolean;
  present: boolean;
  channel: string;
  settle: ((value: unknown) => void) | undefined;
  storageKey: string;
}
const fake = vi.hoisted((): FakeState => ({
  connected: true,
  present: true,
  channel: "chan 1",
  settle: undefined,
  storageKey: "",
}));

vi.mock("@qrlwallet/connect", async (original) => {
  const actual = await original<typeof import("@qrlwallet/connect")>();
  class FakeQrl {
    constructor(options: { storageKey?: string }) {
      fake.storageKey = options.storageKey ?? "";
    }
    isConnected() {
      return fake.connected;
    }
    isWalletPresent() {
      return fake.present;
    }
    getChannelId() {
      return fake.channel;
    }
    request() {
      return new Promise((resolve) => {
        fake.settle = resolve;
      });
    }
  }
  return { ...actual, QRLConnect: FakeQrl };
});

import {
  createRelay,
  inflightSendIds,
  WAKE_DELAY_MS,
  wakeUriFor,
  type PhoneHandoff,
} from "./wallet";

const STORAGE = "qns:test:session";
const options = () => ({
  dappMetadata: {
    name: "QNS",
    url: "https://names.example",
    redirectUrl: "https://names.example/",
  },
  storageKey: STORAGE,
});
function phoneDevice(isPhone = true) {
  const opened: string[] = [];
  const phone: PhoneHandoff = {
    isPhone: () => isPhone,
    open: (uri) => {
      opened.push(uri);
      return Promise.resolve(true);
    },
  };
  return { phone, opened };
}
const send = { method: "qrl_sendTransaction", params: [{}] };

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  fake.connected = true;
  fake.present = true;
  fake.channel = "chan 1";
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the wake address", () => {
  it("is query only and carries the channel id", () => {
    expect(wakeUriFor("abc")).toBe("qrlconnect://?wake=abc");
    expect(wakeUriFor("a b/c")).toBe("qrlconnect://?wake=a%20b%2Fc");
  });
  it("is never built from an empty id", () => {
    expect(wakeUriFor("")).toBeNull();
    expect(wakeUriFor(null)).toBeNull();
    fake.channel = "";
    expect(createRelay(options(), phoneDevice().phone).walletWakeUri()).toBeNull();
  });
});

describe("bringing the wallet app forward for a transaction request", () => {
  it("opens the app once, after the request has left, when the wallet is in the channel", async () => {
    const { phone, opened } = phoneDevice();
    const relay = createRelay(options(), phone);
    void relay.request(send);
    expect(opened).toEqual([]);
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual(["qrlconnect://?wake=chan%201"]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(opened).toHaveLength(1);
  });

  it("leaves a wallet that is away to the library, so one request moves the page once", async () => {
    fake.present = false;
    const { phone, opened } = phoneDevice();
    const relay = createRelay(options(), phone);
    void relay.request(send);
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual([]);
  });

  it("does nothing on a desktop page", async () => {
    const { phone, opened } = phoneDevice(false);
    const relay = createRelay(options(), phone);
    void relay.request(send);
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual([]);
  });

  it("does nothing when the wallet answered first", async () => {
    const { phone, opened } = phoneDevice();
    const relay = createRelay(options(), phone);
    const call = relay.request(send);
    fake.settle?.("0x1");
    await call;
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual([]);
  });

  it("does nothing for a read", async () => {
    const { phone, opened } = phoneDevice();
    const relay = createRelay(options(), phone);
    void relay.request({ method: "qrl_getBlockByNumber", params: ["0x0", false] });
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual([]);
  });

  it("does nothing without a channel id", async () => {
    fake.channel = "";
    const { phone, opened } = phoneDevice();
    const relay = createRelay(options(), phone);
    void relay.request(send);
    await vi.advanceTimersByTimeAsync(WAKE_DELAY_MS + 10);
    expect(opened).toEqual([]);
  });
});

describe("the id of a transaction request", () => {
  const record = (id: string, method = "qrl_sendTransaction") => ({
    id,
    method,
    ts: Date.now(),
  });

  it("reads only transaction requests from the library's stored record", () => {
    localStorage.setItem(
      `${STORAGE}:inflight`,
      JSON.stringify([record("a-1"), record("a-2", "personal_sign"), { id: 3 }, "x"]),
    );
    expect(inflightSendIds(STORAGE)).toEqual(["a-1"]);
    localStorage.setItem(`${STORAGE}:inflight`, "{not json");
    expect(inflightSendIds(STORAGE)).toEqual([]);
    expect(inflightSendIds(undefined)).toEqual([]);
  });

  it("announces the new id after a null, and ignores an id of an earlier request", async () => {
    localStorage.setItem(`${STORAGE}:inflight`, JSON.stringify([record("old-1")]));
    const { phone } = phoneDevice(false);
    const relay = createRelay(options(), phone);
    const seen: unknown[] = [];
    relay.listen("request_id", (id) => seen.push(id));
    void relay.request(send);
    expect(seen).toEqual([null]);
    localStorage.setItem(`${STORAGE}:inflight`, JSON.stringify([record("old-1"), record("new-2")]));
    await vi.advanceTimersByTimeAsync(100);
    expect(seen).toEqual([null, "new-2"]);
  });
});
