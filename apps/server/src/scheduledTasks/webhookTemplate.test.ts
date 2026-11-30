import { assert, describe, it } from "@effect/vitest";

import {
  renderWebhookPrompt,
  templateUsesUnsignedRequestParts,
  WEBHOOK_UNSIGNED_BLOCK_HEADER,
  WEBHOOK_UNSIGNED_VALUE_PREFIX,
  type WebhookRequest,
} from "./webhookTemplate.ts";

const githubPullRequest: WebhookRequest = {
  method: "POST",
  path: "/api/hooks/task-1",
  query: "source=github",
  headers: { "content-type": "application/json", "x-github-event": "pull_request" },
  bodyText: JSON.stringify({
    action: "opened",
    pull_request: { url: "https://github.com/org/repo/pull/45", number: 45, labels: ["bug"] },
  }),
};

describe("renderWebhookPrompt", () => {
  it("sends only what the template names", () => {
    const rendered = renderWebhookPrompt(
      "Review this PR: {{body.pull_request.url}}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, "Review this PR: https://github.com/org/repo/pull/45");
    assert.deepEqual(rendered.missing, []);
  });

  it("reads headers case-insensitively, query parameters and array indexes", () => {
    const rendered = renderWebhookPrompt(
      "{{ headers.X-GitHub-Event }} #{{body.pull_request.number}} {{body.pull_request.labels.0}} {{query.source}}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, "pull_request #45 bug github");
  });

  it("renders objects as JSON and the raw body and request on request", () => {
    const rendered = renderWebhookPrompt(
      "{{body.pull_request.labels}}|{{body}}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, `[\n  "bug"\n]|${githubPullRequest.bodyText}`);
    const request = renderWebhookPrompt("{{request}}", githubPullRequest).prompt;
    assert.isTrue(request.startsWith("POST /api/hooks/task-1?source=github\n"));
    assert.include(request, "x-github-event: pull_request");
    assert.isTrue(request.endsWith(githubPullRequest.bodyText));
  });

  it("renders missing fields empty and reports them once", () => {
    const rendered = renderWebhookPrompt(
      "a={{body.nope}} b={{body.nope}} c={{headers.x-missing}} d={{unknown}}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, "a= b= c= d=");
    assert.deepEqual(rendered.missing, ["body.nope", "headers.x-missing", "unknown"]);
  });

  it("trims placeholder whitespace before resolving and reporting missing fields", () => {
    const rendered = renderWebhookPrompt(
      "{{\tbody.action\n}}|{{  body.nope  }}|{{\nbody.nope\t}}|{{ \t\n }}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, "opened|||");
    assert.deepEqual(rendered.missing, ["body.nope", ""]);
  });

  it("preserves unclosed whitespace-heavy placeholders and resolves later valid ones", () => {
    const unfinished = `Notify {{${" ".repeat(1024)}body`;
    const rendered = renderWebhookPrompt(
      `${unfinished}\n{{body.pull_request.number}}`,
      githubPullRequest,
    );
    assert.equal(rendered.prompt, `${unfinished}\n45`);
    assert.deepEqual(rendered.missing, []);
  });

  it("addresses form-encoded bodies and leaves other bodies to {{body}}", () => {
    const form = renderWebhookPrompt("{{body.text}} by {{body.user_name}}", {
      ...githubPullRequest,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      bodyText: "text=deploy+prod&user_name=alice",
    });
    assert.equal(form.prompt, "deploy prod by alice");

    const plain = renderWebhookPrompt("{{body.field}}{{body}}", {
      ...githubPullRequest,
      headers: { "content-type": "text/plain" },
      bodyText: "build failed",
    });
    assert.equal(plain.prompt, "build failed");
    assert.deepEqual(plain.missing, ["body.field"]);
  });

  it("redacts credentials in whole-request placeholders but not named ones", () => {
    const request: WebhookRequest = {
      ...githubPullRequest,
      query: "source=github&access_token=q-secret",
      headers: {
        ...githubPullRequest.headers,
        authorization: "Bearer h-secret",
        "x-hub-signature-256": "sha256=abc",
      },
    };
    const whole = renderWebhookPrompt("{{request}}|{{headers}}|{{query}}", request).prompt;
    for (const secret of ["q-secret", "h-secret", "sha256=abc"]) {
      assert.notInclude(whole, secret);
    }
    assert.include(whole, "?source=github&access_token=[redacted]\n");
    assert.include(whole, "authorization: [redacted]");
    assert.include(whole, "x-github-event: pull_request");

    const named = renderWebhookPrompt(
      "{{headers.authorization}} {{query.access_token}}",
      request,
    ).prompt;
    assert.equal(named, "Bearer h-secret q-secret");
  });

  it("does not resolve inherited object properties", () => {
    const rendered = renderWebhookPrompt(
      "{{body.constructor}}{{body.__proto__}}",
      githubPullRequest,
    );
    assert.equal(rendered.prompt, "");
  });

  // Attack: relay modifies unsigned headers, query, method, path, or content-type on a signed hook.
  it("strips unsigned request parts in strip mode and ignores content-type header", () => {
    const tampered: WebhookRequest = {
      ...githubPullRequest,
      method: "PUT",
      path: "/api/hooks/tampered",
      query: "x=evil",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-github-event": "evil_event",
      },
    };
    const rendered = renderWebhookPrompt(
      "action={{body.action}}|q={{query.x}}|h={{headers.x-github-event}}|H={{headers}}|Q={{query}}|R={{request}}",
      tampered,
      "strip",
    );
    assert.equal(rendered.prompt, `action=opened|q=|h=|H=|Q=|R=${githubPullRequest.bodyText}`);
    assert.deepEqual(rendered.missing, ["query.x", "headers.x-github-event", "headers", "query"]);
  });

  it("marks unsigned request parts with exact agent-facing prefixes in mark mode", () => {
    const rendered = renderWebhookPrompt(
      "q={{query.source}}|h={{headers.x-github-event}}|H={{headers}}|Q={{query}}|R={{request}}|m={{query.missing}}",
      githubPullRequest,
      "mark",
    );
    assert.include(rendered.prompt, `q=${WEBHOOK_UNSIGNED_VALUE_PREFIX}github|`);
    assert.include(rendered.prompt, `h=${WEBHOOK_UNSIGNED_VALUE_PREFIX}pull_request|`);
    assert.include(rendered.prompt, `H=${WEBHOOK_UNSIGNED_BLOCK_HEADER}\n{`);
    assert.include(rendered.prompt, `Q=${WEBHOOK_UNSIGNED_BLOCK_HEADER}\n{`);
    assert.include(
      rendered.prompt,
      `R=${WEBHOOK_UNSIGNED_BLOCK_HEADER}\nPOST /api/hooks/task-1?source=github\n`,
    );
    assert.isTrue(rendered.prompt.endsWith("|m="));
    assert.deepEqual(rendered.missing, ["query.missing"]);
  });

  it("detects templates that reference unsigned request parts", () => {
    assert.isFalse(templateUsesUnsignedRequestParts("Review {{body.pull_request.url}} {{body}}"));
    assert.isTrue(templateUsesUnsignedRequestParts("Event {{headers.x-github-event}}"));
    assert.isTrue(templateUsesUnsignedRequestParts("All {{headers}}"));
    assert.isTrue(templateUsesUnsignedRequestParts("Query {{ query.x }}"));
    assert.isTrue(templateUsesUnsignedRequestParts("All {{query}}"));
    assert.isTrue(templateUsesUnsignedRequestParts("Raw {{request}}"));
  });
});
