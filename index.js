require("dotenv").config();
const { Client, GatewayIntentBits, EmbedBuilder } = require("discord.js");
const axios = require("axios");

// ── Config ────────────────────────────────────────────────────────────────────
const DISCORD_TOKEN   = process.env.DISCORD_TOKEN;
const CHANNEL_ID      = process.env.DISCORD_CHANNEL_ID;
const RIOT_API_KEY    = process.env.RIOT_API_KEY;
const SUMMONER_NAME   = process.env.SUMMONER_NAME;   // e.g. "Faker"
const SUMMONER_TAG    = process.env.SUMMONER_TAG;    // e.g. "KR1"  (after the #)
const REGION          = (process.env.REGION || "na1").toLowerCase();   // na1, euw1, kr, …
const POLL_INTERVAL   = parseInt(process.env.POLL_INTERVAL_MS || "60000", 10);

// Riot regional routing (for match-v5 endpoints)
const REGIONAL_ROUTES = {
  na1: "americas", br1: "americas", la1: "americas", la2: "americas",
  euw1: "europe",  eun1: "europe",  tr1: "europe",   ru: "europe",
  kr: "asia",      jp1: "asia",
  oc1: "sea",      ph2: "sea",      sg2: "sea",       th2: "sea",   tw2: "sea", vn2: "sea",
};
const REGIONAL = REGIONAL_ROUTES[REGION] || "americas";

// Queue-type names
const QUEUE_NAMES = {
  420: "Ranked Solo/Duo", 440: "Ranked Flex", 450: "ARAM",
  400: "Normal Draft",    430: "Normal Blind",  900: "ARURF",
  1700: "Arena",          1900: "URF",          0: "Custom Game",
};

// ── State ─────────────────────────────────────────────────────────────────────
let lastMatchId   = null;   // populated on first run; won't re-post old games
let puuid         = null;
let summonerName  = null;   // display name resolved from Riot

// ── Discord client ─────────────────────────────────────────────────────────────
const client = new Client({ intents: [GatewayIntentBits.Guilds] });

// ── Riot helpers ──────────────────────────────────────────────────────────────
const riotHeaders = { "X-Riot-Token": RIOT_API_KEY };

async function resolveAccount() {
  const url = `https://${REGIONAL}.api.riotgames.com/riot/account/v1/accounts/by-riot-id/${encodeURIComponent(SUMMONER_NAME)}/${encodeURIComponent(SUMMONER_TAG)}`;
  const { data } = await axios.get(url, { headers: riotHeaders });
  puuid        = data.puuid;
  summonerName = `${data.gameName}#${data.tagLine}`;
  console.log(`[LoL Bot] Tracking: ${summonerName} (puuid: ${puuid.slice(0, 8)}…)`);
}

async function fetchLatestMatchId() {
  const url = `https://${REGIONAL}.api.riotgames.com/lol/match/v5/matches/by-puuid/${puuid}/ids?start=0&count=1`;
  const { data } = await axios.get(url, { headers: riotHeaders });
  return data[0] ?? null;
}

async function fetchMatchDetail(matchId) {
  const url = `https://${REGIONAL}.api.riotgames.com/lol/match/v5/matches/${matchId}`;
  const { data } = await axios.get(url, { headers: riotHeaders });
  return data;
}

// ── Build Discord embed ───────────────────────────────────────────────────────
function buildEmbed(match) {
  const info        = match.info;
  const participant = info.participants.find(p => p.puuid === puuid);

  if (!participant) return null;   // shouldn't happen, but guard anyway

  const won         = participant.win;
  const champion    = participant.championName;
  const kills       = participant.kills;
  const deaths      = participant.deaths;
  const assists     = participant.assists;
  const kda         = deaths === 0 ? "Perfect" : ((kills + assists) / deaths).toFixed(2);
  const cs          = participant.totalMinionsKilled + participant.neutralMinionsKilled;
  const durationMin = Math.floor(info.gameDuration / 60);
  const durationSec = info.gameDuration % 60;
  const queueName   = QUEUE_NAMES[info.queueId] ?? `Queue ${info.queueId}`;
  const damage      = participant.totalDamageDealtToChampions.toLocaleString();
  const gold        = participant.goldEarned.toLocaleString();
  const level       = participant.champLevel;
  const items       = [
    participant.item0, participant.item1, participant.item2,
    participant.item3, participant.item4, participant.item5, participant.item6,
  ].filter(Boolean);

  const color  = won ? 0x57f287 : 0xed4245;   // green / red
  const result = won ? "🏆 Victory" : "💀 Defeat";

  // Spell + rune name resolution isn't in the match data itself (needs DDragon),
  // so we keep it simple and show item IDs for now.
  const itemStr = items.length
    ? items.map(id => `[${id}](https://www.mobafire.com/league-of-legends/item/${id})`).join(" ")
    : "—";

  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(`${result} — ${summonerName}`)
    .setURL(`https://www.op.gg/summoners/${REGION}/${encodeURIComponent(SUMMONER_NAME)}-${encodeURIComponent(SUMMONER_TAG)}`)
    .setThumbnail(`https://ddragon.leagueoflegends.com/cdn/14.9.1/img/champion/${champion}.png`)
    .addFields(
      { name: "🎮 Mode",      value: queueName,                      inline: true },
      { name: "⚔️ Champion",  value: `${champion} (Lv. ${level})`,  inline: true },
      { name: "⏱ Duration",   value: `${durationMin}m ${durationSec}s`, inline: true },
      { name: "📊 KDA",        value: `${kills}/${deaths}/${assists} (${kda})`, inline: true },
      { name: "🌾 CS",         value: `${cs}`,                        inline: true },
      { name: "💛 Gold",       value: gold,                           inline: true },
      { name: "⚡ Damage",     value: damage,                         inline: true },
    )
    .setFooter({ text: `Match ID: ${match.metadata.matchId}` })
    .setTimestamp(info.gameEndTimestamp ?? Date.now());

  return embed;
}

// ── Poll loop ─────────────────────────────────────────────────────────────────
async function poll() {
  try {
    const latest = await fetchLatestMatchId();

    if (!latest) return;   // no games played yet

    if (lastMatchId === null) {
      // First boot — record current latest so we don't spam old games
      lastMatchId = latest;
      console.log(`[LoL Bot] Initialized. Watching for new games after ${latest}`);
      return;
    }

    if (latest === lastMatchId) return;   // no new game

    // New game detected!
    console.log(`[LoL Bot] New match detected: ${latest}`);
    lastMatchId = latest;

    const match  = await fetchMatchDetail(latest);
    const embed  = buildEmbed(match);
    if (!embed) return;

    const channel = await client.channels.fetch(CHANNEL_ID);
    await channel.send({ embeds: [embed] });
  } catch (err) {
    if (err.response?.status === 429) {
      console.warn("[LoL Bot] Rate limited by Riot API — skipping this tick");
    } else {
      console.error("[LoL Bot] Poll error:", err.message);
    }
  }
}

// ── Bot ready ─────────────────────────────────────────────────────────────────
client.once("ready", async () => {
  console.log(`[LoL Bot] Logged in as ${client.user.tag}`);
  try {
    await resolveAccount();
  } catch (err) {
    console.error("[LoL Bot] Failed to resolve Riot account:", err.message);
    process.exit(1);
  }

  // First poll immediately, then on interval
  await poll();
  setInterval(poll, POLL_INTERVAL);
  console.log(`[LoL Bot] Polling every ${POLL_INTERVAL / 1000}s`);
});

client.login(DISCORD_TOKEN);
