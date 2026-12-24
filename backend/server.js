const crypto = require("node:crypto");
const mqtt = require("mqtt");
const { createApplication } = require("./app");

function requiredEnvironmentVariable(env, name, preserveWhitespace = false) {
    const value = env[name];
    if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`La variable d’environnement ${name} est obligatoire.`);
    }
    return preserveWhitespace ? value : value.trim();
}

function boundedInteger(value, name, minimum, maximum) {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
        throw new Error(
            `${name} doit être un entier compris entre ${minimum} et ${maximum}.`
        );
    }
    return parsed;
}

function parseAllowedOrigins(value, production) {
    const origins = (value || "")
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean);

    if (production && origins.length === 0) {
        throw new Error(
            "ALLOWED_ORIGINS doit contenir au moins une origine HTTPS en production."
        );
    }

    return [...new Set(origins.map((origin) => {
        let parsed;
        try {
            parsed = new URL(origin);
        } catch {
            throw new Error("ALLOWED_ORIGINS contient une origine invalide.");
        }

        if (
            !["http:", "https:"].includes(parsed.protocol) ||
            parsed.origin !== origin ||
            parsed.pathname !== "/" ||
            parsed.search ||
            parsed.hash ||
            parsed.username ||
            parsed.password ||
            (production && parsed.protocol !== "https:")
        ) {
            throw new Error(
                "ALLOWED_ORIGINS doit contenir des origines exactes, sans chemin, en HTTPS en production."
            );
        }
        return parsed.origin;
    }))];
}

function loadConfiguration(env = process.env) {
    const environment = env.NODE_ENV || "development";
    if (environment !== "development" && environment !== "production") {
        throw new Error("NODE_ENV doit valoir development ou production.");
    }
    const production = environment === "production";
    const mqttHost = requiredEnvironmentVariable(env, "MQTT_HOST");

    let parsedHost;
    try {
        parsedHost = new URL(`mqtts://${mqttHost}`);
    } catch {
        throw new Error("MQTT_HOST doit être un nom d’hôte valide, sans protocole ni port.");
    }
    if (
        parsedHost.hostname.toLowerCase() !== mqttHost.toLowerCase() ||
        !["", "/"].includes(parsedHost.pathname) ||
        parsedHost.port ||
        parsedHost.username ||
        parsedHost.password
    ) {
        throw new Error("MQTT_HOST doit être un nom d’hôte valide, sans protocole ni port.");
    }

    const allowedOrigins = parseAllowedOrigins(
        env.ALLOWED_ORIGINS || "",
        production
    );
    const mqttUsername = requiredEnvironmentVariable(env, "MQTT_USERNAME");
    const mqttPassword = requiredEnvironmentVariable(
        env,
        "MQTT_PASSWORD",
        true
    );
    if (
        mqttUsername.startsWith("replace_with_") ||
        mqttPassword.trim().startsWith("replace_with_")
    ) {
        throw new Error(
            "Remplacez les valeurs MQTT d’exemple par les nouveaux identifiants EMQX."
        );
    }
    const commandCooldownMs = boundedInteger(
        env.COMMAND_COOLDOWN_MS || "1000",
        "COMMAND_COOLDOWN_MS",
        250,
        60000
    );

    return {
        environment,
        mqttHost,
        mqttPort: boundedInteger(env.MQTT_PORT || "8883", "MQTT_PORT", 1, 65535),
        mqttUsername,
        mqttPassword,
        port: boundedInteger(env.PORT || "3000", "PORT", 1, 65535),
        allowedOrigins,
        commandCooldownMs,
        maxConnections: boundedInteger(
            env.MAX_WEBSOCKET_CONNECTIONS || "100",
            "MAX_WEBSOCKET_CONNECTIONS",
            1,
            10000
        ),
        production
    };
}

function start(configuration = loadConfiguration()) {
    const mqttClient = mqtt.connect(
        `mqtts://${configuration.mqttHost}:${configuration.mqttPort}`,
        {
            username: configuration.mqttUsername,
            password: configuration.mqttPassword,
            clientId: `techelectrique-backend-${crypto.randomBytes(6).toString("hex")}`,
            clean: true,
            connectTimeout: 10000,
            reconnectPeriod: 3000,
            resubscribe: false
        }
    );

    const { server, webSocketServer } = createApplication({
        mqttClient,
        allowedOrigins: configuration.allowedOrigins,
        commandCooldownMs: configuration.commandCooldownMs,
        maxConnections: configuration.maxConnections,
        serveFrontend: !configuration.production
    });

    server.on("error", (error) => {
        const code = typeof error.code === "string" ? error.code : "UNKNOWN";
        console.error(`Erreur du serveur HTTP (${code}).`);
        mqttClient.end(true);
        process.exitCode = 1;
    });

    server.listen(configuration.port, "0.0.0.0", () => {
        console.info(`Backend TechElectrique à l’écoute sur le port ${configuration.port}.`);
    });

    let shuttingDown = false;
    function shutdown() {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.info("Arrêt du backend TechElectrique.");
        for (const client of webSocketServer.clients) {
            client.close(1001, "Arrêt du serveur");
        }
        mqttClient.end(true);
        server.close((error) => {
            if (error) {
                console.error("Fermeture du serveur HTTP impossible.");
                process.exitCode = 1;
            }
        });
        const timeout = setTimeout(() => {
            console.error("Délai dépassé pendant l’arrêt du backend.");
            process.exit(1);
        }, 10000);
        timeout.unref();
    }

    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
}

if (require.main === module) {
    try {
        start();
    } catch (error) {
        console.error("Démarrage impossible :", error.message);
        process.exitCode = 1;
    }
}

module.exports = { loadConfiguration, parseAllowedOrigins, start };
