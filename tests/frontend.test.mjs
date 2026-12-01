import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("../web/llm_prompt_studio.js", import.meta.url), "utf8");

function harness() {
    const requests = [];
    const timers = [];
    const intervals = [];
    const observers = [];
    const toasts = [];
    let extension;
    const graph = { setDirtyCanvas() {} };
    const app = {
        graph,
        extensionManager: { toast: { add: (value) => toasts.push(value) } },
        registerExtension(value) { extension = value; },
    };
    const api = {
        fetchApi(url, options = {}) {
            return new Promise((resolve, reject) => {
                requests.push({ url, options, resolve, reject });
                options.signal?.addEventListener("abort", () => reject(Error("aborted")));
            });
        },
    };
    const widgets = {
        STRING(node, name) {
            return { widget: node.addWidget("text", name, "", () => {}) };
        },
    };
    class Observer {
        constructor(callback) {
            this.callback = callback;
            this.disconnected = false;
            observers.push(this);
        }
        observe(element) { this.element = element; }
        disconnect() { this.disconnected = true; }
    }
    const evaluate = new Function(
        "app", "api", "ComfyWidgets", "setTimeout", "setInterval", "ResizeObserver",
        "AbortController", source.replace(/^import .*;\n/gm, "")
    );
    evaluate(app, api, widgets, (fn) => timers.push(fn), (fn) => intervals.push(fn),
        Observer, AbortController);

    class Node {
        constructor() {
            this.graph = graph;
            this.size = [300, 400];
            this.widgets = [];
            this.properties = {};
            this.addWidget("text", "base_url", "http://example.test/v1");
            this.addWidget("text", "api_key", "test-token");
            this.addWidget("text", "model", "saved-model");
            this.addWidget("toggle", "enabled", true);
            this.addWidget("combo", "target_model", "Krea 2");
            this.addWidget("text", "system_prompt", "saved prompt");
        }
        addWidget(type, name, value, callback = () => {}, options = {}) {
            const w = { type, name, value, callback, options };
            this.widgets.push(w);
            return w;
        }
        setSize(size) { this.size = size; }
        computeSize() { return this.size; }
        onRemoved() { this.removed = true; }
    }
    const widget = (node, name) => node.widgets.find((w) => w.name === name);
    const refresh = (node) => node.widgets.find((w) => w.name.includes("Refresh the model list")).callback();
    const edit = (node, name, value) => {
        const w = widget(node, name);
        w.value = value;
        w.callback(value);
    };
    const flush = () => { while (timers.length) timers.shift()(); };
    const response = (data, ok = true) => ({ ok, status: ok ? 200 : 503, json: async () => data });
    const mount = async () => {
        await extension.beforeRegisterNodeDef(Node, { name: "LLMPromptStudio" });
        const node = new Node();
        node.onNodeCreated();
        node.onConfigure();
        flush();
        return node;
    };
    return { extension, Node, graph, requests, timers, intervals, observers, toasts,
        widget, refresh, edit, flush, response, mount };
}

test("unused extension, saved workflow and connection edits do not probe the LLM", async () => {
    const h = harness();
    const setup = h.extension.setup?.();
    assert.equal(h.requests.length, 0);
    assert.equal(h.intervals.length, 0);
    await setup;
    const n = await h.mount();
    h.edit(n, "base_url", "http://offline.test/v1");
    h.edit(n, "api_key", "new-token");
    h.edit(n, "enabled", false);
    h.edit(n, "enabled", true);
    h.flush();
    assert.equal(h.requests.length, 0);
    assert.equal(h.intervals.length, 0);
    assert.equal(h.widget(n, "model").value, "saved-model");
    assert.equal(h.widget(n, "system_prompt").value, "saved prompt");
    assert.equal(n.widgets[2].name, "model");
    assert.equal(n.widgets.filter(w => w.name === "model").length, 1);
});

test("explicit refresh is single-flight, uses POST and preserves the selected model", async () => {
    const h = harness(), n = await h.mount();
    const first = h.refresh(n);
    await h.refresh(n);
    assert.equal(h.requests.length, 1);
    const r = h.requests[0];
    assert.equal(r.url, "/llm_prompt_studio/models");
    assert.equal(r.options.method, "POST");
    assert.deepEqual(JSON.parse(r.options.body), {base_url:"http://example.test/v1", api_key:"test-token"});
    h.widget(n, "model").value = "edited-while-pending";
    r.resolve(h.response({ models: ["available"], suggested: "available" }));
    await first;
    assert.equal(h.widget(n, "model").value, "edited-while-pending");
    assert.ok(h.widget(n, "model").options.values.includes("available"));
    assert.ok(h.widget(n, "model").options.values.includes("edited-while-pending"));
});

test("connection edits invalidate pending results without allowing overlapping refreshes", async () => {
    const h = harness(), n = await h.mount();
    const first = h.refresh(n);
    h.edit(n, "base_url", "http://other.test/v1");
    // Even an A -> B -> A edit invalidates the first response.
    h.edit(n, "base_url", "http://example.test/v1");
    await h.refresh(n);
    assert.equal(h.requests.length, 1);
    h.requests[0].resolve(h.response({models:["stale"]}));
    await first;
    assert.ok(!h.widget(n, "model").options.values.includes("stale"));
    const next = h.refresh(n);
    assert.equal(h.requests.length, 2);
    h.requests[1].resolve(h.response({models:["fresh"]}));
    await next;
    assert.ok(h.widget(n, "model").options.values.includes("fresh"));
});

test("removal cancels discovery and preserves the original lifecycle hook", async () => {
    const h = harness(), n = await h.mount();
    const first = h.refresh(n);
    n.onRemoved();
    n.graph = null;
    await first;
    assert.equal(h.requests[0].options.signal.aborted, true);
    assert.equal(n.removed, true);
    assert.equal(h.toasts.length, 0);
    await h.refresh(n);
    assert.equal(h.requests.length, 1);
});

test("failed refresh leaves the selection unchanged and can be retried", async () => {
    const h = harness(), n = await h.mount();
    const first = h.refresh(n);
    h.requests[0].resolve(h.response({}, false));
    await first;
    assert.equal(h.widget(n, "model").value, "saved-model");
    assert.equal(h.toasts.length, 1);
    const retry = h.refresh(n);
    h.requests[1].resolve(h.response({models:["fresh"]}));
    await retry;
    assert.ok(h.widget(n, "model").options.values.includes("fresh"));
});

test("execution outcome updates status locally, never via polling", async () => {
    const h = harness(), n = await h.mount();
    n.onExecuted({text:["generated"]});
    assert.equal(n._llmOnline, true);
    const preview = h.widget(n, "generated_text");
    assert.equal(preview.serialize, false);
    assert.equal(preview.options.serialize, false);
    n.onExecuted({text:["error"], llm_error:[true]});
    assert.equal(n._llmOnline, undefined);
    n.onExecuted({text:["fallback"], llm_offline:["offline"]});
    assert.equal(n._llmOnline, false);
    h.edit(n, "enabled", false);
    n.onExecuted({text:["disabled"], llm_disabled:[true]});
    assert.equal(n._llmOnline, undefined);
    assert.equal(h.requests.length, 0);
});

test("template loading is lazy and does not overwrite intervening edits", async () => {
    const h = harness(), n = await h.mount();
    const preset = n.widgets.find(w => w.name.includes("Load preset prompt"));
    const first = preset.callback();
    const second = preset.callback();
    assert.equal(h.requests.length, 1);
    assert.equal(h.requests[0].url, "/llm_prompt_studio/templates");
    h.widget(n, "system_prompt").value = "intervening edit";
    h.requests[0].resolve(h.response({"Krea 2":"preset"}));
    await Promise.all([first, second]);
    assert.equal(h.widget(n, "system_prompt").value, "intervening edit");
    await preset.callback();
    assert.equal(h.requests.length, 1);
    assert.equal(h.widget(n, "system_prompt").value, "preset");
});

test("resize observers disconnect on widget and node teardown, including preview nodes", async () => {
    const h = harness();
    await h.extension.beforeRegisterNodeDef(h.Node, {name:"LLMPromptStudio"});
    const n = new h.Node();
    const w = h.widget(n, "system_prompt");
    w.element = {tagName:"TEXTAREA", dataset:{}, style:{}, offsetHeight:100, isConnected:true};
    let removed = 0;
    w.onRemove = () => { removed++; };
    n.onNodeCreated();
    h.flush();
    assert.equal(h.observers.length, 1);
    const observer = h.observers[0];
    w.element.offsetHeight = 120;
    observer.callback();
    assert.equal(n.size[1], 420);
    w.onRemove();
    assert.equal(removed, 1);
    assert.equal(observer.disconnected, true);
    observer.callback();
    assert.equal(n.size[1], 420);
    // Reinitialization must not stack sizing wrappers.
    const min = w.options.getMinHeight;
    n.onConfigure();
    // Node removal also disconnects other owned observers.
    n.onRemoved();
    n.graph = null;
    h.flush();
    assert.equal(w.options.getMinHeight, min);
    assert.equal(h.observers.length, 1);

    const other = harness();
    await other.extension.beforeRegisterNodeDef(other.Node, {name:"LLMTokenCount"});
    const p = new other.Node();
    const pw = other.widget(p, "system_prompt");
    pw.element = {tagName:"TEXTAREA", dataset:{}, style:{}, offsetHeight:100, isConnected:true};
    p.onConfigure();
    other.flush();
    assert.equal(other.observers.length, 1);
    p.onRemoved();
    assert.equal(other.observers[0].disconnected, true);
    p.graph = null;
    const minHeight = pw.options.getMinHeight;
    p.graph = other.graph;
    p.onAdded(other.graph);
    other.flush();
    assert.equal(other.observers.length, 2);
    assert.equal(pw.options.getMinHeight, minHeight);
    p.onRemoved();
    assert.equal(other.observers[1].disconnected, true);
});
