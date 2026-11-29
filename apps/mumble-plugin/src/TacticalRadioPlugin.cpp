#include "AudioRadioEffects.hpp"
#include "BridgeClient.hpp"
#include "BridgeConfig.hpp"
#include "MumbleIdentity.hpp"
#include "PluginDiagnostics.hpp"
#include "PluginLogger.hpp"
#include "PositionalCache.hpp"
#include "RadioRouter.hpp"
#include "SharedState.hpp"

#include "mumble/plugin/MumblePlugin.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace {
    constexpr std::chrono::milliseconds CACHE_UPDATE_INTERVAL{50};

    constexpr bool ENABLE_DISTANCE_DEBUG = false;

    float clampFloat(float value, float minValue, float maxValue)
    {
        return std::max(minValue, std::min(maxValue, value));
    }

    float distanceBetween(const Vec3& a, const Vec3& b)
    {
        const float dx = a.x - b.x;
        const float dy = a.y - b.y;
        const float dz = a.z - b.z;

        return std::sqrt(dx * dx + dy * dy + dz * dz);
    }

    void muteAudio(
        float* outputPCM,
        uint32_t sampleCount,
        uint16_t channelCount
    )
    {
        if (!outputPCM || sampleCount == 0 || channelCount == 0) {
            return;
        }

        const std::size_t totalSamples =
            static_cast<std::size_t>(sampleCount) *
            static_cast<std::size_t>(channelCount);

        std::memset(outputPCM, 0, totalSamples * sizeof(float));
    }

    float proximityGain(
        float distance,
        float fullVolumeDistance,
        float maxDistance
    )
    {
        fullVolumeDistance = clampFloat(
            fullVolumeDistance,
            0.0f,
            10000.0f
        );

        maxDistance = clampFloat(
            maxDistance,
            fullVolumeDistance + 1.0f,
            10000.0f
        );

        if (distance <= fullVolumeDistance) {
            return 1.0f;
        }

        if (distance >= maxDistance) {
            return 0.0f;
        }

        const float t =
            (distance - fullVolumeDistance) /
            (maxDistance - fullVolumeDistance);

        const float linear = 1.0f - clampFloat(t, 0.0f, 1.0f);

        // Slightly steeper falloff than pure linear.
        return linear * linear;
    }

    const SpeechHearingOverride* findHearingOverride(
        const PlayerRadioState& localPlayer,
        std::uint64_t remoteRobloxUserId
    )
    {
        for (const auto& hearing : localPlayer.hearing) {
            if (hearing.remoteRobloxUserId == remoteRobloxUserId) {
                return &hearing;
            }
        }

        return nullptr;
    }

    void applyMuffledObstructionEffect(
        float* outputPCM,
        uint32_t sampleCount,
        uint16_t channelCount,
        float obstruction
    )
    {
        if (!outputPCM || sampleCount == 0 || channelCount == 0) {
            return;
        }

        obstruction = clampFloat(obstruction, 0.0f, 1.0f);

        if (obstruction <= 0.001f) {
            return;
        }

        const float dryGain = 1.0f - (0.35f * obstruction);
        const float lowpassAmount = 0.18f + (0.67f * obstruction);
        const float blend = 1.0f - lowpassAmount;

        for (uint16_t channel = 0; channel < channelCount; ++channel) {
            float previous = outputPCM[channel];

            for (uint32_t frame = 0; frame < sampleCount; ++frame) {
                const std::size_t index =
                    static_cast<std::size_t>(frame) * channelCount + channel;

                const float input = outputPCM[index];
                previous += (input - previous) * blend;
                outputPCM[index] = previous * dryGain;
            }
        }
    }

    void applyGain(
        float* outputPCM,
        uint32_t sampleCount,
        uint16_t channelCount,
        float gain
    )
    {
        if (!outputPCM || sampleCount == 0 || channelCount == 0) {
            return;
        }

        gain = clampFloat(gain, 0.0f, 2.0f);

        const std::size_t totalSamples =
            static_cast<std::size_t>(sampleCount) *
            static_cast<std::size_t>(channelCount);

        for (std::size_t i = 0; i < totalSamples; ++i) {
            outputPCM[i] *= gain;
        }
    }

    void applyProximityPanAndGain(
        float* outputPCM,
        uint32_t sampleCount,
        uint16_t channelCount,
        const PlayerRadioState& localPlayer,
        const PlayerRadioState& remotePlayer,
        float gain
    )
    {
        if (!outputPCM || sampleCount == 0 || channelCount == 0) {
            return;
        }

        gain = clampFloat(gain, 0.0f, 2.0f);

        if (channelCount < 2) {
            applyGain(outputPCM, sampleCount, channelCount, gain);
            return;
        }

        const float relX = remotePlayer.position.x - localPlayer.position.x;
        const float relZ = remotePlayer.position.z - localPlayer.position.z;

        float forwardX = localPlayer.lookVector.x;
        float forwardZ = localPlayer.lookVector.z;

        const float forwardLength =
            std::sqrt(forwardX * forwardX + forwardZ * forwardZ);

        if (forwardLength > 0.001f) {
            const float invForwardLength = 1.0f / forwardLength;
            forwardX *= invForwardLength;
            forwardZ *= invForwardLength;
        } else {
            forwardX = 0.0f;
            forwardZ = -1.0f;
        }

        // Roblox horizontal right vector from forward.
        const float rightX = -forwardZ;
        const float rightZ = forwardX;

        const float horizontalDistance =
            std::sqrt(relX * relX + relZ * relZ);

        float pan = 0.0f;

        if (horizontalDistance > 0.001f) {
            pan = ((relX * rightX) + (relZ * rightZ)) / horizontalDistance;
            pan = clampFloat(pan, -1.0f, 1.0f);
        }

        // Equal-power-ish pan.
        const float leftGain = std::sqrt((1.0f - pan) * 0.5f) * gain;
        const float rightGain = std::sqrt((1.0f + pan) * 0.5f) * gain;

        float* frame = outputPCM;

        for (uint32_t i = 0; i < sampleCount; ++i) {
            frame[0] *= leftGain;
            frame[1] *= rightGain;
            frame += channelCount;
        }
    }
}

class TacticalRadioPlugin final : public MumblePlugin {
public:
    TacticalRadioPlugin()
        : MumblePlugin(
            "Roblox Spatial Voice",
            "TacticalRadioSoftware",
            "Stable low-lag Roblox proximity voice bridge for Mumble positional audio.",
            "roblox-spatial-voice"
        ),
        m_bridge(m_state) {}

    mumble_error_t init() noexcept override {
        m_config = loadBridgeConfig();
        m_logger.setDefaultPath();

        logAlways("[SpatialStable] init");
        logAlways("[SpatialStable] fileLog=" + m_logger.path());
        logAlways(
            "[SpatialStable] bridge=" + m_config.baseUrl +
            " autoSession=" + (m_config.autoSession ? "true" : "false") +
            " username=" + m_config.localRobloxUsername
        );

        m_contextString =
            "roblox-spatial:" +
            std::to_string(m_config.placeId) +
            ":" +
            m_config.jobId;

        m_identityString = "roblox-spatial-voice";

        m_bridge.start(m_config);
        startCacheThread();

        return MUMBLE_STATUS_OK;
    }

    void shutdown() noexcept override {
        logAlways("[SpatialStable] shutdown");
        stopCacheThread();
        m_bridge.stop();
        clearUsernameCache();
    }

    void releaseResource(const void* pointer) noexcept override {
        (void) pointer;
    }

    uint32_t getFeatures() const noexcept override {
        // IMPORTANT:
        // We intentionally do NOT return MUMBLE_FEATURE_POSITIONAL anymore.
        // Mumble should transport voice only. This plugin now does radio/proximity routing itself.
        return MUMBLE_FEATURE_AUDIO;
    }

    uint32_t deactivateFeatures(uint32_t features) noexcept {
        if ((features & MUMBLE_FEATURE_POSITIONAL) != 0) {
            logAlways("[SpatialStable] Mumble requested POSITIONAL feature deactivation");
        }

        if ((features & MUMBLE_FEATURE_AUDIO) != 0) {
            logAlways("[SpatialStable] Mumble requested AUDIO feature deactivation");
        }

        return MUMBLE_FEATURE_NONE;
    }

    uint8_t initPositionalData(std::vector<ProgramInformation>& programs) noexcept override {
        m_positionalInitCalls.fetch_add(1, std::memory_order_relaxed);

        logAlways(
            "[SpatialStable] positional initialized by Mumble programs=" +
            std::to_string(programs.size())
        );

        return MUMBLE_PDEC_OK;
    }

    void shutdownPositionalData() noexcept override {
        m_positionalShutdownCalls.fetch_add(1, std::memory_order_relaxed);
        logAlways("[SpatialStable] positional shutdown by Mumble");
    }

    MumbleStringWrapper getPositionalDataContextPrefix() noexcept override {
        static const char prefix[] = "roblox-spatial";

        return MumbleStringWrapper{
            prefix,
            sizeof(prefix) - 1,
            false
        };
    }

    bool fetchPositionalData(
        float* avatarPos,
        float* avatarDir,
        float* avatarAxis,
        float* cameraPos,
        float* cameraDir,
        float* cameraAxis,
        const char** context,
        const char** identity
    ) noexcept override {
        m_fetchCalls.fetch_add(1, std::memory_order_relaxed);

        if (
            avatarPos == nullptr ||
            avatarDir == nullptr ||
            avatarAxis == nullptr ||
            cameraPos == nullptr ||
            cameraDir == nullptr ||
            cameraAxis == nullptr ||
            context == nullptr ||
            identity == nullptr
        ) {
            m_fetchFailures.fetch_add(1, std::memory_order_relaxed);
            return false;
        }

        m_positionalCache.copyToMumble(
            avatarPos,
            avatarDir,
            avatarAxis,
            cameraPos,
            cameraDir,
            cameraAxis
        );

        *context = m_contextString.c_str();
        *identity = m_identityString.c_str();

        m_fetchSuccesses.fetch_add(1, std::memory_order_relaxed);
        return true;
    }

    bool onAudioSourceFetched(
        float* outputPCM,
        uint32_t sampleCount,
        uint16_t channelCount,
        uint32_t sampleRate,
        bool isSpeech,
        mumble_userid_t userID
    ) noexcept override {
        (void) sampleRate;

        if (!isSpeech) {
            return false;
        }

        if (!outputPCM || sampleCount == 0 || channelCount == 0) {
            return false;
        }

        const std::string remoteUsername = usernameForUserId(userID);

        if (remoteUsername.empty()) {
            const auto current = m_state.snapshot();
            const std::string selected = m_bridge.selectedRobloxUsername();
            if (current && current->protocolVersion >= 2 && current->complete &&
                PositionalCache::findPlayerByUsername(*current, selected) != nullptr) {
                muteAudio(outputPCM, sampleCount, channelCount);
                return true;
            }
            return false;
        }

        const std::string localUsername = m_bridge.selectedRobloxUsername();

        if (localUsername.empty()) {
            return false;
        }

        const auto snapshot = m_state.snapshot();

        if (!snapshot) {
            return false;
        }

        const PlayerRadioState* localPlayer =
            PositionalCache::findPlayerByUsername(*snapshot, localUsername);

        if (localPlayer == nullptr) {
            return false;
        }

        const PlayerRadioState* remotePlayer =
            PositionalCache::findPlayerByUsername(*snapshot, remoteUsername);

        if (remotePlayer == nullptr) {
            if (snapshot->protocolVersion >= 2 && snapshot->complete) {
                muteAudio(outputPCM, sampleCount, channelCount);
                return true;
            }
            return false;
        }

        const RadioRouteResult radioRoute =
            m_radioRouter.evaluate(*localPlayer, *remotePlayer);

        if (radioRoute.audible) {
            AudioRadioEffects::applyRadioEffect(
                outputPCM,
                sampleCount,
                channelCount,
                radioRoute.volume,
                radioRoute.quality
            );

            AudioRadioEffects::applyHeadsetPan(
                outputPCM,
                sampleCount,
                channelCount,
                radioRoute.ear
            );

            if (shouldLogAudioRoute()) {
                m_logger.logWithoutMumble(
                    "[AudioRoute] remote=" + remoteUsername +
                    " mode=radio" +
                    " channel=" + radioRoute.channel +
                    " ear=" + radioRoute.ear +
                    " volume=" + std::to_string(radioRoute.volume)
                );
            }

            return true;
        }

        const float distance =
            distanceBetween(localPlayer->position, remotePlayer->position);

        float speechMinDistance = remotePlayer->speechMinDistance;
        float speechMaxDistance = remotePlayer->speechMaxDistance;
        float speechVolume = remotePlayer->speechVolume;
        float obstruction = 0.0f;
        bool muffled = false;

        const SpeechHearingOverride* hearing =
            findHearingOverride(*localPlayer, remotePlayer->robloxUserId);

        if (hearing) {
            obstruction = clampFloat(hearing->obstruction, 0.0f, 1.0f);

            speechMaxDistance *= clampFloat(
                hearing->maxDistanceMultiplier,
                0.0f,
                1.0f
            );

            speechVolume *= clampFloat(
                hearing->volumeMultiplier,
                0.0f,
                1.0f
            );

            muffled = hearing->muffled;
        }

        speechMinDistance = clampFloat(
            speechMinDistance,
            0.0f,
            10000.0f
        );

        speechMaxDistance = clampFloat(
            speechMaxDistance,
            speechMinDistance + 1.0f,
            10000.0f
        );

        speechVolume = clampFloat(speechVolume, 0.0f, 2.0f);

        const float gain =
            proximityGain(distance, speechMinDistance, speechMaxDistance) *
            speechVolume;

        if (gain > 0.0f) {
            applyProximityPanAndGain(
                outputPCM,
                sampleCount,
                channelCount,
                *localPlayer,
                *remotePlayer,
                gain
            );

            if (muffled || obstruction > 0.01f) {
                applyMuffledObstructionEffect(
                    outputPCM,
                    sampleCount,
                    channelCount,
                    obstruction
                );
            }

            if (shouldLogAudioRoute()) {
                m_logger.logWithoutMumble(
                    "[AudioRoute] remote=" + remoteUsername +
                    " mode=proximity" +
                    " speechMode=" + remotePlayer->speechMode +
                    " distance=" + std::to_string(distance) +
                    " min=" + std::to_string(speechMinDistance) +
                    " max=" + std::to_string(speechMaxDistance) +
                    " volume=" + std::to_string(speechVolume) +
                    " obstruction=" + std::to_string(obstruction) +
                    " gain=" + std::to_string(gain)
                );
            }

            return true;
        }

        muteAudio(outputPCM, sampleCount, channelCount);

        if (shouldLogAudioRoute()) {
            m_logger.logWithoutMumble(
                "[AudioRoute] remote=" + remoteUsername +
                " mode=muted" +
                " distance=" + std::to_string(distance)
            );
        }

        return true;
    }

    void onServerSynchronized(mumble_connection_t connection) noexcept override {
        clearUsernameCache();
        m_identity.update(m_api, connection);
        logAlways("[SpatialStable] server synchronized username=" + m_identity.username());
    }

    void onServerDisconnected(mumble_connection_t connection) noexcept override {
        (void) connection;

        clearUsernameCache();
        m_identity.clear();
        m_positionalCache.invalidate("SERVER_DISCONNECTED");
        logAlways("[SpatialStable] server disconnected");
    }

private:
    std::string usernameForUserId(mumble_userid_t userID) noexcept {
        {
            std::lock_guard<std::mutex> lock(m_usernameCacheMutex);
            const auto cached = m_usernameCache.find(userID);

            if (cached != m_usernameCache.end()) {
                return cached->second;
            }
        }

        try {
            const mumble_connection_t connection = m_api.getActiveServerConnection();

            if (!m_api.isConnectionSynchronized(connection)) {
                return {};
            }

            const MumbleString username = m_api.getUserName(connection, userID);
            const std::string usernameString = static_cast<std::string>(username);

            if (usernameString.empty()) {
                return {};
            }

            {
                std::lock_guard<std::mutex> lock(m_usernameCacheMutex);
                m_usernameCache[userID] = usernameString;
            }

            return usernameString;
        } catch (...) {
            return {};
        }
    }

    void clearUsernameCache() noexcept {
        std::lock_guard<std::mutex> lock(m_usernameCacheMutex);
        m_usernameCache.clear();
    }

    bool shouldLogAudioRoute() noexcept {
        const std::uint64_t count =
            m_audioRouteLogCounter.fetch_add(1, std::memory_order_relaxed);

        return (count % 100) == 0;
    }

    void runCacheUpdateOnce() noexcept {
        m_identity.refreshIfSynchronized(m_api);
        m_bridge.setMumbleUsername(m_identity.username());

        const std::string username = m_bridge.selectedRobloxUsername();

        if (username.empty()) {
            m_positionalCache.invalidate("NO_MUMBLE_USERNAME");
            return;
        }

        const auto snapshot = m_state.snapshot();

        if (!snapshot) {
            m_positionalCache.invalidate("NO_BRIDGE_SNAPSHOT username=" + username);
            return;
        }

        const PlayerRadioState* localPlayer =
            PositionalCache::findPlayerByUsername(*snapshot, username);

        if (localPlayer == nullptr) {
            m_positionalCache.invalidate(
                "USERNAME_NOT_FOUND_IN_BRIDGE username=" + username +
                " bridgePlayers=" + std::to_string(snapshot->players.size()) +
                " names=[" + PluginDiagnostics::joinPlayerNames(snapshot->players, 16) + "]"
            );
            return;
        }

        m_positionalCache.update(*snapshot, *localPlayer, username);

        if (ENABLE_DISTANCE_DEBUG) {
            m_diagnostics.logDistanceDebug(m_logger, *snapshot, *localPlayer, username);
        }
    }

    void startCacheThread() noexcept {
        bool expected = false;

        if (!m_cacheThreadRunning.compare_exchange_strong(expected, true)) {
            return;
        }

        try {
            m_cacheThread = std::thread([this]() {
                while (m_cacheThreadRunning.load(std::memory_order_relaxed)) {
                    runCacheUpdateOnce();
                    logHeartbeatFromCacheThread();
                    std::this_thread::sleep_for(CACHE_UPDATE_INTERVAL);
                }
            });
        } catch (...) {
            m_cacheThreadRunning.store(false, std::memory_order_relaxed);
            logAlways("[SpatialStable] failed to start cache thread");
        }
    }

    void stopCacheThread() noexcept {
        m_cacheThreadRunning.store(false, std::memory_order_relaxed);

        if (m_cacheThread.joinable()) {
            try {
                m_cacheThread.join();
            } catch (...) {
                // Never throw through Mumble callback boundaries.
            }
        }
    }

    void logHeartbeatFromCacheThread() noexcept {
        PluginCounters counters;
        counters.positionalInitCalls = &m_positionalInitCalls;
        counters.positionalShutdownCalls = &m_positionalShutdownCalls;
        counters.fetchCalls = &m_fetchCalls;
        counters.fetchSuccesses = &m_fetchSuccesses;
        counters.fetchFailures = &m_fetchFailures;

        m_diagnostics.logHeartbeat(
            m_logger,
            m_positionalCache,
            m_bridge.selectedRobloxUsername(),
            counters
        );

        // Temporary diagnostics: once every 10 seconds, not on every 50 ms tick.
        static auto lastBridgeLog = std::chrono::steady_clock::time_point{};
        const auto now = std::chrono::steady_clock::now();
        if (lastBridgeLog.time_since_epoch().count() == 0 ||
            now - lastBridgeLog >= std::chrono::seconds(10)) {
            lastBridgeLog = now;
            m_logger.logWithoutMumble(
                "[BridgeDebug] selectedUsername=" + m_bridge.selectedRobloxUsername() +
                " status=" + m_bridge.lastStatus()
            );
        }
    }

    void logAlways(const std::string& message) noexcept {
        m_logger.log(m_api, message);
    }

private:
    SharedState m_state;
    BridgeClient m_bridge;
    BridgeConfig m_config;

    PluginLogger m_logger;
    MumbleIdentity m_identity;
    PositionalCache m_positionalCache;
    PluginDiagnostics m_diagnostics;
    RadioRouter m_radioRouter;

    std::string m_contextString;
    std::string m_identityString;

    std::atomic<std::uint64_t> m_positionalInitCalls{0};
    std::atomic<std::uint64_t> m_positionalShutdownCalls{0};
    std::atomic<std::uint64_t> m_fetchCalls{0};
    std::atomic<std::uint64_t> m_fetchSuccesses{0};
    std::atomic<std::uint64_t> m_fetchFailures{0};
    std::atomic<std::uint64_t> m_audioRouteLogCounter{0};

    std::mutex m_usernameCacheMutex;
    std::unordered_map<mumble_userid_t, std::string> m_usernameCache;

    std::atomic<bool> m_cacheThreadRunning{false};
    std::thread m_cacheThread;
};

MumblePlugin& MumblePlugin::getPlugin() noexcept {
    static TacticalRadioPlugin plugin;
    return plugin;
}
