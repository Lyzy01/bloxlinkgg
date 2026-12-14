const { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder, EmbedBuilder } = require('discord.js');
const axios = require('axios');
const express = require('express');

// 1. Keep-Alive Web Server for Render
const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (req, res) => res.send('Bot is online!'));
app.listen(PORT, () => console.log(`Web server listening on port ${PORT}`));

// 2. Discord Client Setup
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const VERIFIED_ROLE_NAME = process.env.VERIFIED_ROLE_NAME || 'Verified';

// Temporary storage (Note: resets when Render restarts; upgrade to MongoDB later!)
const pendingVerifications = new Map(); // discordId -> { robloxId, username, code }
const verifiedUsers = new Map();        // discordId -> { robloxId, username }

// 3. Register Slash Commands
const commands = [
  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Start linking your Roblox account')
    .addStringOption(option =>
      option.setName('username')
        .setDescription('Your exact Roblox username')
        .setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('done')
    .setDescription('Complete your Roblox verification after adding the code to your bio'),
  new SlashCommandBuilder()
    .setName('whois')
    .setDescription('Check a member’s linked Roblox account')
    .addUserOption(option =>
      option.setName('member')
        .setDescription('The Discord member to check')
        .setRequired(false)
    )
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}!`);
  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('Slash commands registered!');
  } catch (error) {
    console.error('Failed to register commands:', error);
  }
});

// Helper: Generate random 5-word verification phrase
function generateCode() {
  const words = ['apple', 'orbit', 'brick', 'cloud', 'tiger', 'pixel', 'river', 'spark', 'lunar', 'frost'];
  return Array.from({ length: 5 }, () => words[Math.floor(Math.random() * words.length)]).join(' ');
}

// 4. Command Handling
client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  // --- /VERIFY ---
  if (interaction.commandName === 'verify') {
    const username = interaction.options.getString('username');
    await interaction.deferReply({ ephemeral: true });

    try {
      // Look up Roblox user ID from username
      const res = await axios.post('https://users.roblox.com/v1/usernames/users', {
        usernames: [username],
        excludeBannedUsers: true
      });

      if (!res.data.data || res.data.data.length === 0) {
        return interaction.editReply(`❌ Could not find a Roblox user named **${username}**.`);
      }

      const robloxUser = res.data.data[0];
      const code = generateCode();

      pendingVerifications.set(interaction.user.id, {
        robloxId: robloxUser.id,
        username: robloxUser.name,
        code
      });

      const embed = new EmbedBuilder()
        .setColor(0x00A2FF)
        .setTitle('Roblox Account Verification')
        .setDescription(`Found **${robloxUser.name}** (ID: \`${robloxUser.id}\`).\n\n**Step 1:** Go to your Roblox Profile **About / Bio** section.\n**Step 2:** Paste this exact code into your bio:\n\`\`\`\n${code}\n\`\`\`\n**Step 3:** Come back here and run \`/done\`!`);

      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Error contacting Roblox API. Try again in a moment.');
    }
  }

  // --- /DONE ---
  if (interaction.commandName === 'done') {
    const pending = pendingVerifications.get(interaction.user.id);
    if (!pending) {
      return interaction.reply({ content: '❌ You have no pending verification. Run `/verify` first!', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      // Fetch user's Roblox profile bio
      const profileRes = await axios.get(`https://users.roblox.com/v1/users/${pending.robloxId}`);
      const bio = profileRes.data.description || '';

      if (!bio.includes(pending.code)) {
        return interaction.editReply(`❌ I couldn't find the code \`${pending.code}\` in **${pending.username}**'s Roblox bio yet. Make sure you saved your profile and try \`/done\` again!`);
      }

      // Save verification
      verifiedUsers.set(interaction.user.id, {
        robloxId: pending.robloxId,
        username: pending.username
      });
      pendingVerifications.delete(interaction.user.id);

      // Assign Role & Nickname
      const member = interaction.member;
      const role = interaction.guild.roles.cache.find(r => r.name === VERIFIED_ROLE_NAME);
      let statusNotes = [];

      if (role) {
        await member.roles.add(role).catch(() => statusNotes.push('*(Could not assign role—make sure my bot role is higher than the Verified role!)*'));
      } else {
        statusNotes.push(`*(No role named "${VERIFIED_ROLE_NAME}" found in this server.)*`);
      }

      await member.setNickname(pending.username).catch(() => statusNotes.push('*(Could not change nickname—I cannot rename the server owner or roles above me.)*'));

      await interaction.editReply(`✅ Successfully verified as **${pending.username}**!\n${statusNotes.join('\n')}`);
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Error checking your Roblox profile. Try again shortly.');
    }
  }

  // --- /WHOIS ---
  if (interaction.commandName === 'whois') {
    const target = interaction.options.getUser('member') || interaction.user;
    const data = verifiedUsers.get(target.id);

    if (!data) {
      return interaction.reply({ content: `❓ **${target.username}** hasn't verified a Roblox account yet.`, ephemeral: true });
    }

    const embed = new EmbedBuilder()
      .setColor(0x2ECC71)
      .setTitle(`${target.username}'s Roblox Profile`)
      .addFields(
        { name: 'Roblox Username', value: data.username, inline: true },
        { name: 'Roblox ID', value: `${data.robloxId}`, inline: true },
        { name: 'Profile Link', value: `[View on Roblox](https://www.roblox.com/users/${data.robloxId}/profile)` }
      );

    await interaction.reply({ embeds: [embed] });
  }
});

client.login(TOKEN);
