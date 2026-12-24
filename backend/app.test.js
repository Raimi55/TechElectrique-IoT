const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { once } = require("node:events");
const test = require("node:test");
const WebSocket = require("ws");
const { createApplication } = require("./app");
const { loadConfiguration } = require("./server");

function createMockMqttClient() {
    const client = new EventEmitter();
    client.connected = false;
    client.published = [];
    client.subscriptions = [];
    client.nextPublishError = null;
    client.nextSubscribeError = null;
    client.subscribe = (topic, options, callback) => {
        client.subscriptions.push({ topic, options });
        callback(client.nextSubscribeError, [{ topic, qos: options.qos }]);
        client.nextSubscribeError = null;
    };
    client.publish = (topic, value, options, callback) => {
        client.published.push({ topic, value, options });
        callback(client.nextPublishError);
        client.nextPublishError = null;
    };
    return client;
}

async function startApplication(options = {}) {
    const mqttClient = createMockMqttClient();
    const application = createApplication({
        mqttClient,
        logger: { info() {}, warn() {}, error() {} },
        ...options
    });
    await new Promise((resolve) => {
        application.server.listen(0, "127.0.0.1", resolve);
    });
    const address = application.server.address();
    return {
        ...application,
        mqttClient,
        url: `ws://127.0.0.1:${address.port}/ws`
    };
}

async function connectClient(url, origin) {
    const socket = new WebSocket(url, origin ? { origin } : {});
    const messages = [];
    socket.on("message", (message) => {
        messages.push(JSON.parse(message.toString()));
    });
    await once(socket, "open");
    return {
        socket,
        messages,
        waitFor(predicate) {
            const existing = messages.find(predicate);
            if (existing) {
                return Promise.resolve(existing);
            }
            return new Promise((resolve, reject) => {
                const timeout = setTimeout(() => {
                    socket.off("message", listener);
                    reject(new Error("Délai dépassé en attendant un message WebSocket."));
                }, 1000);
                const listener = (message) => {
                    const parsed = JSON.parse(message.toString());
                    if (predicate(parsed)) {
                        clearTimeout(timeout);
                        socket.off("message", listener);
                        resolve(parsed);
                    }
                };
                socket.on("message", listener);
            });
        }
    };
}

async function rejectedWebSocket(url, origin) {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(url, { origin });
        const timeout = setTimeout(() => {
            socket.terminate();
            reject(new Error("Délai dépassé en attendant le refus WebSocket."));
        }, 1000);
        socket.on("error", () => {});
        socket.once("open", () => {
            clearTimeout(timeout);
            socket.terminate();
            reject(new Error("La connexion WebSocket aurait dû être refusée."));
        });
        socket.once("unexpected-response", (_request, response) => {
            clearTimeout(timeout);
            response.resume();
            resolve(response.statusCode);
        });
    });
}

async function closeApplication(application, clients) {
    for (const client of clients) {
        client.socket.terminate();
    }
    await new Promise((resolve) => application.server.close(resolve));
}

test("diffuse les mesures à tous les visiteurs et transmet la dernière mesure aux nouveaux", async (t) => {
    const application = await startApplication();
    const clients = [];
    t.after(() => closeApplication(application, clients));
    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");
    assert.deepEqual(application.mqttClient.subscriptions, [
        {
            topic: "techelectrique/esp32/potentiometre",
            options: { qos: 0 }
        }
    ]);

    const first = await connectClient(application.url);
    const second = await connectClient(application.url);
    clients.push(first, second);
    await first.waitFor((message) => message.type === "status");
    await second.waitFor((message) => message.type === "status");

    const payload = Buffer.from(JSON.stringify({ raw: 2048, percent: 50 }));
    application.mqttClient.emit(
        "message",
        "techelectrique/esp32/potentiometre",
        payload
    );

    const firstMeasurement = await first.waitFor(
        (message) => message.type === "potentiometer"
    );
    const secondMeasurement = await second.waitFor(
        (message) => message.type === "potentiometer"
    );
    assert.deepEqual(firstMeasurement.data, { raw: 2048, percent: 50 });
    assert.deepEqual(secondMeasurement.data, { raw: 2048, percent: 50 });

    const lateVisitor = await connectClient(application.url);
    clients.push(lateVisitor);
    const cachedMeasurement = await lateVisitor.waitFor(
        (message) => message.type === "potentiometer"
    );
    assert.deepEqual(cachedMeasurement.data, { raw: 2048, percent: 50 });
});

test("publie ON/OFF et limite globalement la fréquence des commandes", async (t) => {
    let currentTime = 10000;
    const application = await startApplication({
        commandCooldownMs: 100,
        clock: () => currentTime
    });
    const clients = [];
    t.after(() => closeApplication(application, clients));
    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");

    const visitor = await connectClient(application.url);
    const secondVisitor = await connectClient(application.url);
    clients.push(visitor, secondVisitor);
    await visitor.waitFor((message) => message.type === "status");
    await secondVisitor.waitFor((message) => message.type === "status");

    visitor.socket.send("not-json");
    const invalidJson = await visitor.waitFor(
        (message) => message.type === "error" && message.message === "Commande invalide."
    );
    assert.equal(invalidJson.message, "Commande invalide.");

    visitor.socket.send(JSON.stringify({
        type: "command",
        value: "ON",
        topic: "techelectrique/#"
    }));
    const invalid = await visitor.waitFor(
        (message) =>
            message.type === "error" &&
            message.message.includes("ON et OFF")
    );
    assert.match(invalid.message, /ON et OFF/);
    assert.equal(application.mqttClient.published.length, 0);

    const previousErrors = visitor.messages.filter(
        (message) => message.type === "error"
    ).length;
    visitor.socket.send(JSON.stringify({ type: "command", value: "ONN" }));
    const invalidValue = await visitor.waitFor(
        (message) =>
            message.type === "error" &&
            visitor.messages.filter((received) => received.type === "error").length >
                previousErrors
    );
    assert.match(invalidValue.message, /ON et OFF/);
    assert.equal(application.mqttClient.published.length, 0);

    visitor.socket.send(JSON.stringify({ type: "command", value: "ON" }));
    const sent = await visitor.waitFor(
        (message) => message.type === "command_result" && message.value === "ON"
    );
    assert.equal(sent.ok, true);
    secondVisitor.socket.send(JSON.stringify({ type: "command", value: "OFF" }));
    const limited = await secondVisitor.waitFor(
        (message) =>
            message.type === "command_result" &&
            message.value === "OFF" &&
            !message.ok
    );
    assert.match(limited.message, /patienter/);

    currentTime += 101;
    secondVisitor.socket.send(JSON.stringify({ type: "command", value: "OFF" }));
    const turnedOff = await secondVisitor.waitFor(
        (message) =>
            message.type === "command_result" &&
            message.value === "OFF" &&
            message.ok
    );
    assert.equal(turnedOff.ok, true);
    assert.deepEqual(application.mqttClient.published, [
        {
            topic: "techelectrique/esp32/led",
            value: "ON",
            options: { qos: 0, retain: false }
        },
        {
            topic: "techelectrique/esp32/led",
            value: "OFF",
            options: { qos: 0, retain: false }
        }
    ]);
});

test("refuse les origines non autorisées et limite les connexions simultanées", async (t) => {
    const application = await startApplication({
        allowedOrigins: ["http://localhost:3000"],
        maxConnections: 1
    });
    const clients = [];
    t.after(() => closeApplication(application, clients));

    assert.equal(
        await rejectedWebSocket(application.url, "https://intrus.example"),
        403
    );

    const visitor = await connectClient(application.url, "http://localhost:3000");
    clients.push(visitor);
    assert.equal(
        await rejectedWebSocket(application.url, "http://localhost:3000"),
        503
    );

    visitor.socket.close();
    await once(visitor.socket, "close");
    const replacement = await connectClient(
        application.url,
        "http://localhost:3000"
    );
    clients.push(replacement);
});

test("rejette les trames trop grandes et masque les détails d’erreur MQTT", async (t) => {
    const application = await startApplication();
    const clients = [];
    t.after(() => closeApplication(application, clients));
    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");

    const visitor = await connectClient(application.url);
    clients.push(visitor);
    await visitor.waitFor(
        (message) => message.type === "status" && message.status === "connected"
    );

    application.mqttClient.nextPublishError = Object.assign(
        new Error("private connection detail"),
        { code: "EFAIL" }
    );
    visitor.socket.send(JSON.stringify({ type: "command", value: "ON" }));
    const failedCommand = await visitor.waitFor(
        (message) => message.type === "command_result" && message.value === "ON"
    );
    assert.equal(failedCommand.ok, false);
    assert.doesNotMatch(JSON.stringify(failedCommand), /private connection detail/);

    const closed = once(visitor.socket, "close");
    visitor.socket.send("x".repeat(2048));
    const [code] = await closed;
    assert.equal(code, 1009);
});

test("l’endpoint de santé ne marque pas MQTT connecté après une coupure", async (t) => {
    const application = await startApplication();
    const clients = [];
    t.after(() => closeApplication(application, clients));

    let response = await fetch(
        `http://127.0.0.1:${application.server.address().port}/healthz`
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
        status: "degraded",
        mqtt: "disconnected"
    });

    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");
    response = await fetch(
        `http://127.0.0.1:${application.server.address().port}/healthz`
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
        status: "ok",
        mqtt: "connected"
    });

    application.mqttClient.connected = false;
    response = await fetch(
        `http://127.0.0.1:${application.server.address().port}/healthz`
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
        status: "degraded",
        mqtt: "disconnected"
    });
});

test("valide la configuration de production avant de démarrer", () => {
    const validConfiguration = {
        NODE_ENV: "production",
        MQTT_HOST: "v6f5f9b2.aka.eu-central-1.emqxsl.com",
        MQTT_PORT: "8883",
        MQTT_USERNAME: "new-user-placeholder",
        MQTT_PASSWORD: "example-placeholder-not-a-secret",
        PORT: "3000",
        ALLOWED_ORIGINS: "https://techelectrique.pages.dev",
        COMMAND_COOLDOWN_MS: "1000",
        MAX_WEBSOCKET_CONNECTIONS: "100"
    };

    const configuration = loadConfiguration(validConfiguration);
    assert.deepEqual(configuration.allowedOrigins, [
        "https://techelectrique.pages.dev"
    ]);
    assert.equal(configuration.maxConnections, 100);
    assert.throws(
        () => loadConfiguration({ ...validConfiguration, ALLOWED_ORIGINS: "" }),
        /ALLOWED_ORIGINS/
    );
    assert.throws(
        () =>
            loadConfiguration({
                ...validConfiguration,
                ALLOWED_ORIGINS: "http://techelectrique.pages.dev"
            }),
        /HTTPS/
    );
    assert.throws(
        () =>
            loadConfiguration({
                ...validConfiguration,
                ALLOWED_ORIGINS: "https://techelectrique.pages.dev/dashboard"
            }),
        /origines exactes/
    );
    assert.throws(
        () =>
            loadConfiguration({
                ...validConfiguration,
                MQTT_PASSWORD: "replace_with_new_mqtt_password"
            }),
        /valeurs MQTT d’exemple/
    );
});

test("refuse les mesures invalides et diffuse la reconnexion MQTT", async (t) => {
    const application = await startApplication();
    const clients = [];
    t.after(() => closeApplication(application, clients));
    const visitor = await connectClient(application.url);
    clients.push(visitor);

    application.mqttClient.emit(
        "message",
        "techelectrique/esp32/potentiometre",
        Buffer.from(JSON.stringify({ raw: 5000, percent: 120 }))
    );
    assert.equal(
        visitor.messages.some((message) => message.type === "potentiometer"),
        false
    );

    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");
    await visitor.waitFor(
        (message) => message.type === "status" && message.status === "connected"
    );
    application.mqttClient.emit("offline");
    const offline = await visitor.waitFor(
        (message) => message.type === "status" && message.status === "disconnected"
    );
    assert.equal(offline.status, "disconnected");

    application.mqttClient.connected = true;
    application.mqttClient.emit("connect");
    const reconnected = await visitor.waitFor(
        (message) => message.type === "status" && message.status === "connected"
    );
    assert.equal(reconnected.status, "connected");
});
