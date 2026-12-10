import type { Mock } from "vitest";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress } from "viem";
import { VanaStorage } from "../providers/vana-storage";
import { StorageError } from "../index";
import { parseWeb3SignedHeader } from "../../auth/web3-signed";

const TEST_PK = `0x${"a".repeat(64)}` as `0x${string}`;
const ENDPOINT = "https://storage.example.com";
const OWNER_ADDRESS = "0x0000000000000000000000000000000000000001" as const;

function makeSigner() {
  const account = privateKeyToAccount(TEST_PK);
  return {
    address: account.address,
    signMessage: (msg: string) => account.signMessage({ message: msg }),
  };
}

function makeStorage(fetchImpl: Mock) {
  return new VanaStorage({
    endpoint: ENDPOINT,
    signer: makeSigner(),
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
}

function jsonResponse(body: unknown, status = 200, statusText?: string) {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

describe("VanaStorage", () => {
  describe("constructor", () => {
    it("requires a signer", () => {
      expect(
        () =>
          new VanaStorage({
            // @ts-expect-error - intentionally invalid
            signer: undefined,
          }),
      ).toThrow(StorageError);
    });

    it("defaults endpoint to https://storage.vana.org", async () => {
      const fetchImpl = vi.fn().mockResolvedValue(
        jsonResponse({
          key: "0x.../scope/at",
          url: "https://storage.vana.org/v1/blobs/0x.../scope/at",
          etag: "etag",
          size: 5,
        }),
      );
      const storage = new VanaStorage({
        signer: makeSigner(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      await storage.upload(
        new Blob([new Uint8Array([1, 2, 3, 4, 5])]),
        "scope/at",
      );
      const [calledUrl, init] = fetchImpl.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toMatch(/^https:\/\/storage\.vana\.org\//);
      // The signed `aud` claim must use the new origin too — otherwise
      // worker-side audience checks would still expect the legacy host.
      const headers = init.headers as Record<string, string>;
      const parsed = parseWeb3SignedHeader(headers["authorization"]);
      expect(parsed.payload.aud).toBe("https://storage.vana.org");
    });

    it("trims trailing slashes from endpoint", () => {
      const storage = new VanaStorage({
        endpoint: "https://storage.example.com///",
        signer: makeSigner(),
      });
      expect(storage.getConfig().name).toBe("vana-storage");
    });
  });

  describe("upload", () => {
    let mockFetch: Mock;
    let storage: VanaStorage;
    let signerAddress: string;

    beforeEach(() => {
      mockFetch = vi.fn();
      storage = makeStorage(mockFetch);
      signerAddress = makeSigner().address.toLowerCase();
    });

    it("requires a filename", async () => {
      await expect(
        storage.upload(new Blob([new Uint8Array([1])])),
      ).rejects.toThrow(StorageError);
    });

    it("rejects filenames that don't have exactly two segments", async () => {
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "scope-only"),
      ).rejects.toThrow(/exactly '\{scope\}\/\{collectedAt\}'/);
      await expect(
        storage.upload(
          new Blob([new Uint8Array([1])]),
          "scope/collectedAt/extra",
        ),
      ).rejects.toThrow(/exactly '\{scope\}\/\{collectedAt\}'/);
    });

    it("rejects filenames with empty or traversal segments", async () => {
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "/at"),
      ).rejects.toThrow(/non-empty/);
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "scope/"),
      ).rejects.toThrow(/non-empty/);
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "../at"),
      ).rejects.toThrow(/non-empty/);
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "scope/.."),
      ).rejects.toThrow(/non-empty/);
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "./at"),
      ).rejects.toThrow(/non-empty/);
    });

    it("PUTs to /v1/blobs/{owner}/{scope}/{collectedAt} with Web3Signed auth", async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `${signerAddress}/instagram.profile/2026-05-08T20:00:00.000Z`,
          url: `${ENDPOINT}/v1/blobs/${signerAddress}/instagram.profile/2026-05-08T20:00:00.000Z`,
          etag: "etag-1",
          size: 4,
        }),
      );

      const result = await storage.upload(
        new Blob([new Uint8Array([1, 2, 3, 4])], {
          type: "application/octet-stream",
        }),
        "instagram.profile/2026-05-08T20:00:00.000Z",
      );

      const [calledUrl, init] = mockFetch.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/blobs/${signerAddress}/instagram.profile/2026-05-08T20%3A00%3A00.000Z`,
      );
      expect(init.method).toBe("PUT");
      const headers = init.headers as Record<string, string>;
      expect(headers["authorization"]).toMatch(/^Web3Signed /);

      const parsed = parseWeb3SignedHeader(headers["authorization"]);
      expect(parsed.payload.method).toBe("PUT");
      expect(parsed.payload.aud).toBe(ENDPOINT);
      expect(parsed.payload.bodyHash).toMatch(/^sha256:/);

      expect(result.url).toBe(
        `${ENDPOINT}/v1/blobs/${signerAddress}/instagram.profile/2026-05-08T20:00:00.000Z`,
      );
      expect(result.size).toBe(4);
      expect(result.contentType).toBe("application/octet-stream");
      expect(result.metadata).toMatchObject({ etag: "etag-1" });
    });

    it("uses the configured owner namespace when signer is a registered server", async () => {
      const ownerLower = OWNER_ADDRESS.toLowerCase();
      storage = new VanaStorage({
        endpoint: ENDPOINT,
        ownerAddress: OWNER_ADDRESS,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `${ownerLower}/instagram.profile/2026-05-08T20:00:00.000Z`,
          url: `${ENDPOINT}/v1/blobs/${ownerLower}/instagram.profile/2026-05-08T20:00:00.000Z`,
          etag: "etag-owner",
          size: 4,
        }),
      );

      await storage.upload(
        new Blob([new Uint8Array([1, 2, 3, 4])]),
        "instagram.profile/2026-05-08T20:00:00.000Z",
      );

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/blobs/${ownerLower}/instagram.profile/2026-05-08T20%3A00%3A00.000Z`,
      );
    });

    it("throws StorageError on non-2xx upload response", async () => {
      mockFetch.mockResolvedValue(
        jsonResponse({ error: "FORBIDDEN" }, 403, "Forbidden"),
      );
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "scope/at"),
      ).rejects.toThrow(/upload failed/i);
    });

    it("retries upload when vana-storage returns RATE_LIMITED with retryAfter", async () => {
      mockFetch
        .mockResolvedValueOnce(
          jsonResponse(
            {
              error: "RATE_LIMITED",
              message: "Rate limit exceeded",
              retryAfter: 0,
            },
            429,
            "Too Many Requests",
          ),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: `${signerAddress}/scope/at`,
            url: `${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`,
            etag: "etag-retry",
            size: 1,
          }),
        );

      const result = await storage.upload(
        new Blob([new Uint8Array([1])]),
        "scope/at",
      );

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.metadata).toMatchObject({ etag: "etag-retry" });
    });

    it("honors Retry-After headers when retrying upload rate limits", async () => {
      mockFetch
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ error: "RATE_LIMITED" }), {
            status: 429,
            statusText: "Too Many Requests",
            headers: {
              "Content-Type": "application/json",
              "Retry-After": "0",
            },
          }),
        )
        .mockResolvedValueOnce(
          jsonResponse({
            key: `${signerAddress}/scope/at`,
            url: `${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`,
            etag: "etag-header",
            size: 1,
          }),
        );

      const result = await storage.upload(
        new Blob([new Uint8Array([1])]),
        "scope/at",
      );

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(result.metadata).toMatchObject({ etag: "etag-header" });
    });

    it("wraps fetch errors as StorageError(UPLOAD_ERROR)", async () => {
      mockFetch.mockRejectedValue(new Error("ECONNREFUSED"));
      await expect(
        storage.upload(new Blob([new Uint8Array([1])]), "scope/at"),
      ).rejects.toMatchObject({ code: "UPLOAD_ERROR" });
    });
  });

  describe("download", () => {
    let mockFetch: Mock;
    let storage: VanaStorage;
    let signerAddress: string;

    beforeEach(() => {
      mockFetch = vi.fn();
      storage = makeStorage(mockFetch);
      signerAddress = makeSigner().address.toLowerCase();
    });

    it("GETs the blob with Web3Signed auth", async () => {
      const ciphertext = new Uint8Array([10, 20, 30]);
      mockFetch.mockResolvedValue(new Response(ciphertext, { status: 200 }));
      const url = `${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`;
      const blob = await storage.download(url);

      const [calledUrl, init] = mockFetch.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe(url);
      expect(init.method).toBe("GET");
      const headers = init.headers as Record<string, string>;
      expect(headers["authorization"]).toMatch(/^Web3Signed /);

      const buf = new Uint8Array(await blob.arrayBuffer());
      expect(Array.from(buf)).toEqual([10, 20, 30]);
    });

    it("signs the read as storage verifies it: aud, GET, chain-scoped path, empty body", async () => {
      // vana-storage READ_AUTH_MODE=enforce refuses unsigned blob reads; the
      // signer may be the owner or a server registered to the owner.
      const ownerLower = OWNER_ADDRESS.toLowerCase();
      storage = new VanaStorage({
        endpoint: ENDPOINT,
        network: "moksha",
        ownerAddress: OWNER_ADDRESS,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      mockFetch.mockResolvedValue(new Response(new Uint8Array([1])));
      const path = `/v1/chains/14800/blobs/${ownerLower}/scope/at`;

      await storage.download(`${ENDPOINT}${path}`);

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      const header = (init.headers as Record<string, string>)["authorization"];
      const parsed = parseWeb3SignedHeader(header);
      expect(parsed.payload).toMatchObject({
        aud: ENDPOINT,
        method: "GET",
        uri: path,
        bodyHash:
          "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      });
      expect(
        await recoverMessageAddress({
          message: parsed.payloadBase64,
          signature: parsed.signature,
        }),
      ).toBe(makeSigner().address);
    });

    it("downloads from the configured owner namespace when signer differs", async () => {
      const ownerLower = OWNER_ADDRESS.toLowerCase();
      storage = new VanaStorage({
        endpoint: ENDPOINT,
        ownerAddress: OWNER_ADDRESS,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      const ciphertext = new Uint8Array([10, 20, 30]);
      mockFetch.mockResolvedValue(new Response(ciphertext, { status: 200 }));
      const url = `${ENDPOINT}/v1/blobs/${ownerLower}/scope/at`;

      const blob = await storage.download(url);

      const [calledUrl, init] = mockFetch.mock.calls[0] as [
        string,
        RequestInit,
      ];
      expect(calledUrl).toBe(url);
      expect(init.method).toBe("GET");
      const buf = new Uint8Array(await blob.arrayBuffer());
      expect(Array.from(buf)).toEqual([10, 20, 30]);
    });

    it("rejects URLs from other hosts", async () => {
      await expect(
        storage.download("https://evil.example.com/v1/blobs/x/y/z"),
      ).rejects.toThrow(/does not match storage endpoint/);
    });

    it("rejects malformed URLs", async () => {
      await expect(storage.download("not-a-url")).rejects.toThrow(StorageError);
    });

    it("rejects same-host URLs outside /v1/blobs/{signer}/...", async () => {
      const ownerLower = signerAddress;
      // Wrong path prefix
      await expect(
        storage.download(`${ENDPOINT}/v1/usage/${ownerLower}/scope/at`),
      ).rejects.toThrow(/must be \/v1\/blobs/);
      // Wrong owner
      await expect(
        storage.download(
          `${ENDPOINT}/v1/blobs/0x0000000000000000000000000000000000000001/scope/at`,
        ),
      ).rejects.toThrow(/must be \/v1\/blobs/);
      // Too few segments
      await expect(
        storage.download(`${ENDPOINT}/v1/blobs/${ownerLower}/scope`),
      ).rejects.toThrow(/must be \/v1\/blobs/);
      // Path traversal in scope/collectedAt
      await expect(
        storage.download(`${ENDPOINT}/v1/blobs/${ownerLower}/../at`),
      ).rejects.toThrow();
    });

    it("throws StorageError on non-2xx download response", async () => {
      mockFetch.mockResolvedValue(new Response("", { status: 404 }));
      await expect(
        storage.download(`${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`),
      ).rejects.toThrow(/download failed/i);
    });
  });

  describe("delete", () => {
    let mockFetch: Mock;
    let storage: VanaStorage;
    let signerAddress: string;

    beforeEach(() => {
      mockFetch = vi.fn();
      storage = makeStorage(mockFetch);
      signerAddress = makeSigner().address.toLowerCase();
    });

    it("DELETEs with Web3Signed auth and returns true on 2xx", async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 204 }));
      const ok = await storage.delete(
        `${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`,
      );
      expect(ok).toBe(true);

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(init.method).toBe("DELETE");
      const headers = init.headers as Record<string, string>;
      expect(headers["authorization"]).toMatch(/^Web3Signed /);
    });

    it("returns false on 404", async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 404 }));
      const ok = await storage.delete(
        `${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`,
      );
      expect(ok).toBe(false);
    });

    it("throws on other non-2xx responses", async () => {
      mockFetch.mockResolvedValue(new Response(null, { status: 500 }));
      await expect(
        storage.delete(`${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`),
      ).rejects.toThrow(/delete failed/i);
    });
  });

  describe("list", () => {
    it("throws NOT_IMPLEMENTED", async () => {
      const storage = new VanaStorage({
        endpoint: ENDPOINT,
        signer: makeSigner(),
        fetchImpl: vi.fn() as unknown as typeof fetch,
      });
      await expect(storage.list()).rejects.toMatchObject({
        code: "NOT_IMPLEMENTED",
      });
    });
  });

  describe("chain-scoped storage", () => {
    const MAINNET = 1480;
    const MOKSHA = 14800;
    let mockFetch: Mock;
    let signerAddress: string;

    beforeEach(() => {
      mockFetch = vi.fn();
      signerAddress = makeSigner().address.toLowerCase();
    });

    function makeChainStorage(chainId: number) {
      return new VanaStorage({
        endpoint: ENDPOINT,
        chainId,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
    }

    function makeNetworkStorage(network: "mainnet" | "moksha") {
      return new VanaStorage({
        endpoint: ENDPOINT,
        network,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
    }

    it("rejects unsupported chainId values at construction", () => {
      expect(
        () =>
          new VanaStorage({
            endpoint: ENDPOINT,
            chainId: -1,
            signer: makeSigner(),
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      ).toThrow(/Unsupported vana-storage chainId '-1'/);
    });

    it("rejects unsupported network values at construction", () => {
      expect(
        () =>
          new VanaStorage({
            endpoint: ENDPOINT,
            network: "preview" as unknown as "moksha",
            signer: makeSigner(),
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      ).toThrow(/Unsupported vana-storage network 'preview'/);
    });

    it("uploads to the chain namespace resolved from a typed network", async () => {
      const storage = makeNetworkStorage("moksha");
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `chains/${MOKSHA}/${signerAddress}/scope/at`,
          url: `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
          etag: "etag-network",
          size: 1,
        }),
      );

      await storage.upload(new Blob([new Uint8Array([1])]), "scope/at");

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
      );
    });

    it("accepts matching network and chainId configuration", async () => {
      const storage = new VanaStorage({
        endpoint: ENDPOINT,
        network: "mainnet",
        chainId: MAINNET,
        signer: makeSigner(),
        fetchImpl: mockFetch as unknown as typeof fetch,
      });
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `chains/${MAINNET}/${signerAddress}/scope/at`,
          url: `${ENDPOINT}/v1/chains/${MAINNET}/blobs/${signerAddress}/scope/at`,
          etag: "etag-network-chain",
          size: 1,
        }),
      );

      await storage.upload(new Blob([new Uint8Array([1])]), "scope/at");

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/chains/${MAINNET}/blobs/${signerAddress}/scope/at`,
      );
    });

    it("rejects mismatched network and chainId configuration", () => {
      expect(
        () =>
          new VanaStorage({
            endpoint: ENDPOINT,
            network: "moksha",
            chainId: MAINNET,
            signer: makeSigner(),
            fetchImpl: mockFetch as unknown as typeof fetch,
          }),
      ).toThrow(/network 'moksha' resolves to chainId '14800', not '1480'/);
    });

    it("still supports explicit chainId for custom or future networks", async () => {
      const customChainId = 99999;
      const storage = makeChainStorage(customChainId);
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `chains/${customChainId}/${signerAddress}/scope/at`,
          url: `${ENDPOINT}/v1/chains/${customChainId}/blobs/${signerAddress}/scope/at`,
          etag: "etag-custom-chain",
          size: 1,
        }),
      );

      await storage.upload(new Blob([new Uint8Array([1])]), "scope/at");

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/chains/${customChainId}/blobs/${signerAddress}/scope/at`,
      );
    });

    it("uploads to /v1/chains/{chainId}/blobs/... when chainId is set", async () => {
      const storage = makeChainStorage(MOKSHA);
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `chains/${MOKSHA}/${signerAddress}/scope/at`,
          url: `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
          etag: "etag-chain",
          size: 1,
        }),
      );

      await storage.upload(new Blob([new Uint8Array([1])]), "scope/at");

      const [calledUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(calledUrl).toBe(
        `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
      );
    });

    it("keeps the Web3Signed audience as the endpoint origin, not the chain", async () => {
      const storage = makeChainStorage(MAINNET);
      mockFetch.mockResolvedValue(
        jsonResponse({
          key: `chains/${MAINNET}/${signerAddress}/scope/at`,
          url: `${ENDPOINT}/v1/chains/${MAINNET}/blobs/${signerAddress}/scope/at`,
          etag: "etag-aud",
          size: 1,
        }),
      );

      await storage.upload(new Blob([new Uint8Array([1])]), "scope/at");

      const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      const headers = init.headers as Record<string, string>;
      const parsed = parseWeb3SignedHeader(headers["authorization"]);
      expect(parsed.payload.aud).toBe(ENDPOINT);
      expect(parsed.payload.uri).toBe(
        `/v1/chains/${MAINNET}/blobs/${signerAddress}/scope/at`,
      );
    });

    it("different chains produce distinct paths for the same owner/scope/timestamp", async () => {
      const respond = () =>
        mockFetch.mockResolvedValueOnce(
          jsonResponse({ key: "k", url: `${ENDPOINT}/x`, etag: "e", size: 1 }),
        );

      respond();
      await makeChainStorage(MOKSHA).upload(
        new Blob([new Uint8Array([1])]),
        "scope/at",
      );
      respond();
      await makeChainStorage(MAINNET).upload(
        new Blob([new Uint8Array([1])]),
        "scope/at",
      );

      const [mokshaUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      const [mainnetUrl] = mockFetch.mock.calls[1] as [string, RequestInit];
      expect(mokshaUrl).toContain(`/v1/chains/${MOKSHA}/blobs/`);
      expect(mainnetUrl).toContain(`/v1/chains/${MAINNET}/blobs/`);
      expect(mokshaUrl).not.toBe(mainnetUrl);
    });

    it("downloads and deletes chain-scoped URLs on the same endpoint", async () => {
      const storage = makeChainStorage(MOKSHA);
      const url = `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`;

      mockFetch.mockResolvedValueOnce(
        new Response(new Uint8Array([9]), { status: 200 }),
      );
      const blob = await storage.download(url);
      expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([9]);

      mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
      expect(await storage.delete(url)).toBe(true);

      const [downloadUrl] = mockFetch.mock.calls[0] as [string, RequestInit];
      const [deleteUrl] = mockFetch.mock.calls[1] as [string, RequestInit];
      expect(downloadUrl).toBe(url);
      expect(deleteUrl).toBe(url);
    });

    it("rejects a mainnet-scoped URL when configured for moksha", async () => {
      const storage = makeChainStorage(MOKSHA);
      await expect(
        storage.download(
          `${ENDPOINT}/v1/chains/${MAINNET}/blobs/${signerAddress}/scope/at`,
        ),
      ).rejects.toThrow(/does not match provider namespace/);
    });

    it("rejects a moksha-scoped URL when configured for mainnet", async () => {
      const storage = makeChainStorage(MAINNET);
      await expect(
        storage.delete(
          `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
        ),
      ).rejects.toThrow(/does not match provider namespace/);
    });

    it("rejects a legacy unscoped URL when configured for a chain", async () => {
      const storage = makeChainStorage(MOKSHA);
      await expect(
        storage.download(`${ENDPOINT}/v1/blobs/${signerAddress}/scope/at`),
      ).rejects.toThrow(/does not match provider namespace/);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects a non-numeric chain segment", async () => {
      const storage = makeChainStorage(MOKSHA);
      await expect(
        storage.download(
          `${ENDPOINT}/v1/chains/testnet/blobs/${signerAddress}/scope/at`,
        ),
      ).rejects.toThrow(/must be \/v1\/chains\/14800\/blobs/);
    });

    it("legacy (unscoped) provider rejects chain-scoped URLs", async () => {
      const storage = makeStorage(mockFetch);
      await expect(
        storage.download(
          `${ENDPOINT}/v1/chains/${MOKSHA}/blobs/${signerAddress}/scope/at`,
        ),
      ).rejects.toThrow(/does not match provider namespace/);
    });
  });

  describe("getConfig", () => {
    it("reports auth required and list disabled", () => {
      const storage = new VanaStorage({
        endpoint: ENDPOINT,
        signer: makeSigner(),
      });
      const cfg = storage.getConfig();
      expect(cfg.name).toBe("vana-storage");
      expect(cfg.requiresAuth).toBe(true);
      expect(cfg.features.list).toBe(false);
      expect(cfg.features.upload).toBe(true);
      expect(cfg.features.download).toBe(true);
      expect(cfg.features.delete).toBe(true);
    });
  });
});

describe("VanaStorage.deleteScope", () => {
  it("signs DELETE {prefix}/{owner}/{scope} with the same Web3Signed shape as uploads", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      jsonResponse({
        deleted: true,
        scope: "instagram.profile",
        count: 3,
        totalBytes: 4096,
      }),
    );
    const storage = makeStorage(fetchImpl);
    const signer = makeSigner();

    const result = await storage.deleteScope(
      signer.address,
      "instagram.profile",
    );

    expect(result).toEqual({
      deleted: true,
      scope: "instagram.profile",
      count: 3,
      totalBytes: 4096,
    });
    const owner = signer.address.toLowerCase();
    const [calledUrl, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(`${ENDPOINT}/v1/blobs/${owner}/instagram.profile`);
    expect(init.method).toBe("DELETE");
    expect(init.body).toBeUndefined();

    const headers = init.headers as Record<string, string>;
    const parsed = parseWeb3SignedHeader(headers["authorization"]);
    expect(parsed.payload).toMatchObject({
      aud: ENDPOINT,
      method: "DELETE",
      uri: `/v1/blobs/${owner}/instagram.profile`,
      bodyHash:
        "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    });
    expect(
      (
        await recoverMessageAddress({
          message: parsed.payloadBase64,
          signature: parsed.signature,
        })
      ).toLowerCase(),
    ).toBe(owner);
  });

  it("uses the chain-scoped prefix when a network is configured", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ deleted: true, scope: "x.y", count: 0, totalBytes: 0 }),
      );
    const signer = makeSigner();
    const storage = new VanaStorage({
      endpoint: ENDPOINT,
      chainId: 14800,
      signer,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    await storage.deleteScope(signer.address, "x.y");

    const [calledUrl] = fetchImpl.mock.calls[0] as [string];
    expect(calledUrl).toBe(
      `${ENDPOINT}/v1/chains/14800/blobs/${signer.address.toLowerCase()}/x.y`,
    );
  });

  it("accepts the configured owner case-insensitively and uses it in the path", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        jsonResponse({ deleted: true, scope: "x.y", count: 1, totalBytes: 9 }),
      );
    const storage = makeStorage(fetchImpl);
    const signer = makeSigner();

    await storage.deleteScope(
      signer.address.toUpperCase().replace("0X", "0x") as `0x${string}`,
      "x.y",
    );
    const [calledUrl] = fetchImpl.mock.calls[0] as [string];
    expect(calledUrl).toBe(
      `${ENDPOINT}/v1/blobs/${signer.address.toLowerCase()}/x.y`,
    );
  });

  it("refuses to sign for another owner's namespace", async () => {
    const fetchImpl = vi.fn();
    const storage = makeStorage(fetchImpl);

    await expect(
      storage.deleteScope(OWNER_ADDRESS, "x.y"),
    ).rejects.toMatchObject({
      code: "INVALID_OWNER",
      provider: "vana-storage",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects scopes that are not a single path segment", async () => {
    const fetchImpl = vi.fn();
    const storage = makeStorage(fetchImpl);
    const signer = makeSigner();

    for (const scope of ["", "a/b", ".", ".."]) {
      await expect(
        storage.deleteScope(signer.address, scope),
      ).rejects.toMatchObject({ code: "INVALID_SCOPE" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("treats any 2xx as success even when the body is empty, null, an array, or mistyped", async () => {
    const signer = makeSigner();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("null", { status: 200 }))
      .mockResolvedValueOnce(new Response("[]", { status: 200 }))
      .mockResolvedValueOnce(new Response("<html>", { status: 200 }))
      .mockResolvedValueOnce(
        jsonResponse({
          deleted: "yes",
          scope: 7,
          count: "3",
          totalBytes: -1,
        }),
      );
    const storage = makeStorage(fetchImpl);
    const fallback = {
      deleted: true,
      scope: "x.y",
      count: 0,
      totalBytes: 0,
    };

    for (let i = 0; i < 5; i += 1) {
      await expect(storage.deleteScope(signer.address, "x.y")).resolves.toEqual(
        fallback,
      );
    }
  });

  it("wraps HTTP failures and network errors as StorageError", async () => {
    const signer = makeSigner();

    const failing = makeStorage(
      vi
        .fn()
        .mockResolvedValue(
          new Response("nope", { status: 503, statusText: "Unavailable" }),
        ),
    );
    await expect(
      failing.deleteScope(signer.address, "x.y"),
    ).rejects.toMatchObject({
      code: "DELETE_FAILED",
      message: "vana-storage scope delete failed: 503 Unavailable - nope",
    });

    const network = makeStorage(vi.fn().mockRejectedValue(new Error("ECONN")));
    await expect(
      network.deleteScope(signer.address, "x.y"),
    ).rejects.toMatchObject({
      code: "DELETE_ERROR",
      message: "vana-storage scope delete network error: ECONN",
    });
  });
});
