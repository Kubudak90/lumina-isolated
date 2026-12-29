// A JSON-RPC proxy in front of the local node (the in-process Hardhat network) that fails chosen
// requests on demand, and a client with the transport `hardhat run --network <http network>` gives
// scripts/deploy-lighter-isolated.js (hardhat's HttpProvider and its wrappers under hardhat-ethers'
// HardhatEthersProvider). Tests then see the errors the script sees from a remote node.
//
// Failure kinds (`fail({ method, selector?, kind, ... })`; `selector` matches the eth_call data):
//   http429   HTTP 429 with the live node's body (-32016 "over rate limit"). The live node sends no
//             Retry-After, and hardhat then backs off for about 32 s before it gives up with -32005;
//             a Retry-After above hardhat's 5 s limit makes it give up at once with the same error.
//   rpcError  HTTP 200 with a JSON-RPC error { code, message } (-32016 "over rate limit", -32603, ...)
//   revert    HTTP 200 with the node's execution error { code: 3, message: "execution reverted", data }
//   result    HTTP 200 with a fixed result (e.g. null for a receipt the node does not return)
//   drop      the connection is closed without an answer
//   hang      no answer at all (the client times out)
// Forwarded requests that the local node reverts are answered as anvil and geth do (EIP-1474
// execution error, code 3, with the revert data).
const http = require("node:http");

const LIVE_RATE_LIMIT = { code: -32016, message: "over rate limit" };

async function startFaultProxy(hre) {
    const rules = [];
    const server = http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const msg = JSON.parse(body);
        const reply = (status, payload, headers = {}) => {
            res.writeHead(status, { "content-type": "application/json", ...headers });
            res.end(JSON.stringify(payload));
        };
        if (Array.isArray(msg)) return reply(200, await Promise.all(msg.map((m) => forward(hre, m))));
        const selector = msg.method === "eth_call" ? String(msg.params?.[0]?.data ?? msg.params?.[0]?.input ?? "").slice(0, 10) : null;
        const rule = rules.find((r) => r.method === msg.method && (!r.selector || r.selector === selector) && r.times > 0);
        if (!rule) return reply(200, await forward(hre, msg));
        rule.times -= 1;
        rule.hits += 1;
        const error = (e) => ({ jsonrpc: "2.0", id: msg.id, error: e });
        if (rule.kind === "http429") return reply(429, error(LIVE_RATE_LIMIT), { "retry-after": "10" });
        if (rule.kind === "rpcError") return reply(200, error({ code: rule.code, message: rule.message }));
        if (rule.kind === "revert") return reply(200, error({ code: 3, message: "execution reverted", data: rule.data ?? "0x" }));
        if (rule.kind === "result") return reply(200, { jsonrpc: "2.0", id: msg.id, result: rule.result ?? null });
        if (rule.kind === "drop") return req.socket.destroy();
        if (rule.kind === "hang") return undefined;
        throw new Error(`unknown failure kind ${rule.kind}`);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
        url: `http://127.0.0.1:${server.address().port}`,
        /** Fail the matching requests `times` times (default: until clear()); returns the rule (its `hits`). */
        fail(rule) {
            const r = { times: Infinity, hits: 0, ...rule };
            rules.push(r);
            return r;
        },
        clear() {
            rules.length = 0;
        },
        async close() {
            const closed = new Promise((resolve) => server.close(resolve));
            server.closeAllConnections();
            await closed;
        },
    };
}

async function forward(hre, msg) {
    try {
        return { jsonrpc: "2.0", id: msg.id, result: await hre.network.provider.request({ method: msg.method, params: msg.params }) };
    } catch (err) {
        const error = err.data !== undefined ? { code: 3, message: "execution reverted", data: err.data } : { code: err.code ?? -32603, message: err.message };
        return { jsonrpc: "2.0", id: msg.id, error };
    }
}

/** An ethers provider for `url` built as `hardhat run --network <name>` builds it for an HTTP network. */
async function remoteProvider(hre, url, { timeout = 20_000, name = "faultProxy" } = {}) {
    const { createProvider } = require("hardhat/internal/core/providers/construction");
    const { HardhatEthersProvider } = require("@nomicfoundation/hardhat-ethers/internal/hardhat-ethers-provider");
    const network = { url, timeout, httpHeaders: {}, accounts: "remote", gas: "auto", gasPrice: "auto", gasMultiplier: 1 };
    const config = { ...hre.config, networks: { ...hre.config.networks, [name]: network } };
    return new HardhatEthersProvider(await createProvider(config, name, hre.artifacts), name);
}

module.exports = { startFaultProxy, remoteProvider, LIVE_RATE_LIMIT };
