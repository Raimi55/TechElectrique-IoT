const express = require("express");
const http = require("node:http");
const path = require("node:path");
const { WebSocket, WebSocketServer } = require("ws");

const POTENTIOMETER_TOPIC = "techelectrique/esp32/potentiometre";
const LED_TOPIC = "techelectrique/esp32/led";
const MAX_PAYLOAD_BYTES = 1024;

function safeErrorCode(error) {
    const code = error && typeof error.code === "string" ? error.code : "";
    return /^[A-Z0-9_]{1,40}$/.test(code) ? code : "UNKNOWN";
}

function createApplication({
    mqttClient,
    allowedOrigins = [],
    commandCooldownMs = 1000,
    maxConnections = 100,
    clock = Date.now,
    serveFrontend = false,
    logger = console
} = {}) {
    if (!mqttClient || typeof mqttClient.on !== "function") {
        throw new TypeError("Un client MQTT valide est requis.");
    }
    if (
        !Array.isArray(allowedOrigins) ||
        allowedOrigins.some((origin) => typeof origin !== "string")
    ) {
        throw new TypeError("allowedOrigins doit être une liste d’origines.");
    }
    if (!Number.isInteger(commandCooldownMs) || commandCooldownMs < 1) {
        throw new RangeError("commandCooldownMs doit être un entier positif.");
    }
    if (!Number.isInteger(maxConnections) || maxConnections < 1) {
        throw new RangeError("maxConnections doit être un entier positif.");
    }
    if (typeof clock !== "function") {
        throw new TypeError("clock doit être une fonction.");
    }

    const app = express();
    app.disable("x-powered-by");
    app.use((_request, response, next) => {
        response.setHeader("X-Content-Type-Options", "nosniff");
        response.setHeader("Cache-Control", "no-store");
        next();
    });

    let mqttStatus = "disconnected";
    let mqttConnected = false;
    let latestPotentiometer = null;
    let connectionEpoch = 0;
    let lastGlobalCommandAt = 0;

    function setMqttStatus(status) {
        mqttStatus = status;
        mqttConnected = status === "connected";
        broadcast({ type: "status", status });
    }

    function getCurrentMqttStatus() {
        if (!mqttClient.connected && mqttStatus === "connected") {
            connectionEpoch += 1;
            mqttConnected = false;
            mqttStatus = "disconnected";
            broadcast({ type: "status", status: mqttStatus });
        }
        return mqttStatus;
    }

    app.get("/healthz", (_request, response) => {
        const status = getCurrentMqttStatus();
        const ready = status === "connected" && mqttClient.connected;
        response
            .status(ready ? 200 : 503)
            .json({
                status: ready ? "ok" : "degraded",
                mqtt: ready ? "connected" : status
            });
    });

    if (serveFrontend) {
        app.use(express.static(path.join(__dirname, "..", "frontend")));
    }

    const server = http.createServer(app);
    const webSocketServer = new WebSocketServer({
        noServer: true,
        maxPayload: MAX_PAYLOAD_BYTES
    });

    function send(client, message) {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(message), (error) => {
                if (error) {
                    logger.warn(
                        `Erreur d’envoi WebSocket (${safeErrorCode(error)}).`
                    );
                }
            });
        }
    }

    function broadcast(message) {
        for (const client of webSocketServer.clients) {
            send(client, message);
        }
    }

    function rejectUpgrade(socket, statusCode, reason) {
        socket.end(
            `HTTP/1.1 ${statusCode} ${reason}\r\n` +
            "Connection: close\r\n" +
            "Content-Length: 0\r\n\r\n"
        );
    }

    server.on("upgrade", (request, socket, head) => {
        socket.on("error", (error) => {
            logger.warn(`Erreur de transport WebSocket (${safeErrorCode(error)}).`);
        });

        let requestPath;
        try {
            requestPath = new URL(request.url, "http://localhost").pathname;
        } catch {
            rejectUpgrade(socket, 400, "Bad Request");
            return;
        }

        if (requestPath !== "/ws") {
            rejectUpgrade(socket, 404, "Not Found");
            return;
        }

        const origin = request.headers.origin;
        if (allowedOrigins.length > 0 && (!origin || !allowedOrigins.includes(origin))) {
            rejectUpgrade(socket, 403, "Forbidden");
            return;
        }

        if (webSocketServer.clients.size >= maxConnections) {
            rejectUpgrade(socket, 503, "Service Unavailable");
            return;
        }

        webSocketServer.handleUpgrade(request, socket, head, (client) => {
            webSocketServer.emit("connection", client, request);
        });
    });

    webSocketServer.on("connection", (client) => {
        let lastClientCommandAt = 0;
        client.on("error", (error) => {
            logger.warn(`Erreur de connexion WebSocket (${safeErrorCode(error)}).`);
        });

        send(client, { type: "status", status: getCurrentMqttStatus() });
        if (latestPotentiometer) {
            send(client, {
                type: "potentiometer",
                data: latestPotentiometer
            });
        }

        client.on("message", (rawMessage) => {
            let request;
            try {
                request = JSON.parse(rawMessage.toString());
            } catch {
                send(client, { type: "error", message: "Commande invalide." });
                return;
            }

            if (
                !request ||
                typeof request !== "object" ||
                Array.isArray(request) ||
                Object.keys(request).length !== 2 ||
                request.type !== "command" ||
                (request.value !== "ON" && request.value !== "OFF")
            ) {
                send(client, {
                    type: "error",
                    message: "Seules les commandes ON et OFF sont autorisées."
                });
                return;
            }

            const now = clock();
            if (
                now - lastGlobalCommandAt < commandCooldownMs ||
                now - lastClientCommandAt < commandCooldownMs
            ) {
                send(client, {
                    type: "command_result",
                    value: request.value,
                    ok: false,
                    message: "Limite globale de commandes atteinte ; veuillez patienter."
                });
                return;
            }

            if (getCurrentMqttStatus() !== "connected" || !mqttConnected) {
                send(client, {
                    type: "command_result",
                    value: request.value,
                    ok: false,
                    message: "Broker MQTT indisponible."
                });
                return;
            }

            lastGlobalCommandAt = now;
            lastClientCommandAt = now;

            try {
                mqttClient.publish(
                    LED_TOPIC,
                    request.value,
                    { qos: 0, retain: false },
                    (error) => {
                        send(client, {
                            type: "command_result",
                            value: request.value,
                            ok: !error,
                            message: error
                                ? "Échec de l’envoi de la commande."
                                : `Commande ${request.value} transmise.`
                        });
                        if (error) {
                            logger.error(
                                `Échec de publication MQTT (${safeErrorCode(error)}).`
                            );
                        }
                    }
                );
            } catch (error) {
                send(client, {
                    type: "command_result",
                    value: request.value,
                    ok: false,
                    message: "Échec de l’envoi de la commande."
                });
                logger.error(
                    `Échec de publication MQTT (${safeErrorCode(error)}).`
                );
            }
        });
    });

    function handleMqttConnect() {
        const currentEpoch = ++connectionEpoch;
        setMqttStatus("connecting");

        try {
            mqttClient.subscribe(
                POTENTIOMETER_TOPIC,
                { qos: 0 },
                (error) => {
                    if (
                        currentEpoch !== connectionEpoch ||
                        !mqttClient.connected
                    ) {
                        return;
                    }
                    if (error) {
                        setMqttStatus("disconnected");
                        logger.error(
                            `Échec de l’abonnement MQTT (${safeErrorCode(error)}).`
                        );
                        return;
                    }

                    setMqttStatus("connected");
                    logger.info("Connexion MQTT et abonnement prêts.");
                }
            );
        } catch (error) {
            if (currentEpoch === connectionEpoch) {
                setMqttStatus("disconnected");
                logger.error(
                    `Échec de l’abonnement MQTT (${safeErrorCode(error)}).`
                );
            }
        }
    }

    function markMqttDisconnected(status = "disconnected") {
        connectionEpoch += 1;
        setMqttStatus(status);
    }

    mqttClient.on("connect", handleMqttConnect);
    mqttClient.on("reconnect", () => {
        markMqttDisconnected("reconnecting");
        logger.info("Reconnexion au broker MQTT...");
    });
    mqttClient.on("offline", () => {
        markMqttDisconnected();
        logger.warn("Broker MQTT hors ligne.");
    });
    mqttClient.on("close", () => markMqttDisconnected());
    mqttClient.on("end", () => markMqttDisconnected());
    mqttClient.on("error", (error) => {
        logger.error(`Erreur MQTT (${safeErrorCode(error)}).`);
        if (!mqttClient.connected && mqttConnected) {
            markMqttDisconnected();
        }
    });
    mqttClient.on("message", (topic, payload) => {
        if (topic !== POTENTIOMETER_TOPIC || !mqttConnected || !mqttClient.connected) {
            return;
        }
        if (!Buffer.isBuffer(payload) || payload.length > MAX_PAYLOAD_BYTES) {
            logger.warn("Mesure MQTT trop grande ou de format invalide ignorée.");
            return;
        }

        let data;
        try {
            data = JSON.parse(payload.toString());
        } catch {
            logger.warn("Message de potentiomètre JSON invalide ignoré.");
            return;
        }

        if (
            !data ||
            typeof data !== "object" ||
            Array.isArray(data) ||
            !Number.isInteger(data.raw) ||
            data.raw < 0 ||
            data.raw > 4095 ||
            typeof data.percent !== "number" ||
            !Number.isFinite(data.percent) ||
            data.percent < 0 ||
            data.percent > 100
        ) {
            logger.warn("Valeurs de potentiomètre invalides ignorées.");
            return;
        }

        latestPotentiometer = {
            raw: data.raw,
            percent: data.percent
        };
        broadcast({
            type: "potentiometer",
            data: latestPotentiometer
        });
    });

    if (mqttClient.connected) {
        handleMqttConnect();
    }

    return { app, server, webSocketServer };
}

module.exports = { createApplication };
