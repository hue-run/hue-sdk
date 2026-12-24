import { describe, expect, test } from "bun:test";
import { createHue } from "../src/index.js";
import { apiKey, attr, receiver } from "./sdk-receiver.js";

/**
 * Stand-ins for OAuth and request-signature material. They are not secrets.
 * Outbound capture must not copy them onto an exported span.
 */
const material = {
  code: "PLACEHOLDER_AUTH_CODE",
  codeVerifier: "PLACEHOLDER_CODE_VERIFIER",
  codeChallenge: "PLACEHOLDER_CODE_CHALLENGE",
  assertion: "PLACEHOLDER_ASSERTION",
  clientAssertion: "PLACEHOLDER_CLIENT_ASSERTION",
  samlResponse: "PLACEHOLDER_SAML_RESPONSE",
  jwt: "PLACEHOLDER_JWT",
  signature: "PLACEHOLDER_SIGNATURE",
  amzSignature: "PLACEHOLDER_AMZ_SIGNATURE",
  namedCode: "PLACEHOLDER_NAMED_CODE",
  nestedVerifier: "PLACEHOLDER_NESTED_VERIFIER",
} as const;

describe("outbound HTTP capture credential boundary", () => {
  test("does not export OAuth or signature material from a default Hue client", async () => {
    const endpoint = receiver();
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    const hue = createHue({
      apiKey,
      baseUrl: endpoint.url,
      serviceName: "http-oauth-redaction",
      liveSpans: false,
    });
    const origin = `http://127.0.0.1:${target.port}`;
    try {
      const form = new URLSearchParams({
        grant_type: "authorization_code",
        code: material.code,
        code_verifier: material.codeVerifier,
        code_challenge: material.codeChallenge,
        assertion: material.assertion,
        client_assertion: material.clientAssertion,
        SAMLResponse: material.samlResponse,
        jwt: material.jwt,
      });
      expect(
        await fetch(`${origin}/oauth/token`, { method: "POST", body: form }).then((response) =>
          response.json(),
        ),
      ).toEqual({ ok: true });

      const jsonBody = {
        code: material.code,
        code_verifier: material.codeVerifier,
        client_assertion: material.clientAssertion,
        nested: { code_verifier: material.nestedVerifier, jwt: material.jwt },
        headers: [{ name: "code", value: material.namedCode }],
        tools: [{ name: "lookup" }],
        mcp_servers: [],
      };
      expect(
        await fetch(`${origin}/oauth/token.json`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(jsonBody),
        }).then((response) => response.json()),
      ).toEqual({ ok: true });

      const signed = new URL(`${origin}/object`);
      signed.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256");
      signed.searchParams.set("X-Amz-Signature", material.amzSignature);
      signed.searchParams.set("Signature", material.signature);
      expect(await fetch(signed).then((response) => response.json())).toEqual({ ok: true });

      await hue.flush();
      const records = endpoint.accepted().filter((span) => attr(span, "http.request.method"));
      expect(records).toHaveLength(3);
      for (const span of records) {
        const input = attr(span, "input.value")?.stringValue;
        expect(typeof input).toBe("string");
        expect(input?.length).toBeGreaterThan(0);
      }
      const wire = JSON.stringify(endpoint.accepted());
      for (const value of Object.values(material)) expect(wire).not.toContain(value);
    } finally {
      await hue.shutdownSafe();
      await target.stop(true);
      await endpoint.server.stop(true);
    }
  });
});
