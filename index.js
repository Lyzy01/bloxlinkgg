const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits
} = require('discord.js');
const axios = require('axios');
const express = require('express');
const mongoose = require('mongoose');

// 1. Keep-Alive Web Server for Render
const app = express();
const PORT = process.env.PORT || 3000;
app.get('/', (req, res) => res.send('Bot is online!'));
app.listen(PORT, () => console.log(`Web server listening on port ${PORT}`));

// 2. MongoDB Schemas
const verifiedSchema = new mongoose.Schema({
  discordId: { type: String, required: true, unique: true },
  robloxId: { type: Number, required: true },
  username: { type: String, required: true }
});

const bindSchema = new mongoose.Schema({
  guildId: { type: String, required: true },
  groupId: { type: Number, required: true },
  minRank: { type: Number, required: true },
  roleId: { type: String, required: true }
});

const VerifiedUser = mongoose.model('VerifiedUser', verifiedSchema);
const RoleBind = mongoose.model('RoleBind', bindSchema);

// 3. Discord Client Setup
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
});

const TOKEN = process.env.DISCORD_TOKEN;
const CLIENT_ID = process.env.CLIENT_ID;
const MONGO_URI = process.env.MONGO_URI;
const VERIFIED_ROLE_NAME = process.env.VERIFIED_ROLE_NAME || 'Verified';

const pendingVerifications = new Map(); // discordId -> { robloxId, username, code }

// 4. Slash Commands
const commands = [
  new SlashCommandBuilder()
    .setName('verify')
    .setDescription('Start linking your Roblox account')
    .addStringOption(opt =>
      opt.setName('username').setDescription('Your exact Roblox username').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('done')
    .setDescription('Finish verification after adding the code to your Roblox bio'),
  new SlashCommandBuilder()
    .setName('update')
    .setDescription('Sync your Discord nickname and group rank roles')
    .addUserOption(opt =>
      opt.setName('member').setDescription('Member to update (mods only for others)').setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('unverify')
    .setDescription('Unlink your verified Roblox account'),
  new SlashCommandBuilder()
    .setName('whois')
    .setDescription('View a member’s linked Roblox profile, avatar, and account age')
    .addUserOption(opt =>
      opt.setName('member').setDescription('Discord member to look up').setRequired(false)
    ),
  new SlashCommandBuilder()
    .setName('bind')
    .setDescription('Bind a Roblox group rank to a Discord role')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addIntegerOption(opt =>
      opt.setName('group_id').setDescription('Roblox Group ID').setRequired(true)
    )
    .addIntegerOption(opt =>
      opt.setName('min_rank').setDescription('Minimum Roblox rank number (0-255)').setRequired(true)
    )
    .addRoleOption(opt =>
      opt.setName('role').setDescription('Discord role to assign').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('unbind')
    .setDescription('Remove a role bind for a Discord role')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addRoleOption(opt =>
      opt.setName('role').setDescription('Discord role to unbind').setRequired(true)
    ),
  new SlashCommandBuilder()
    .setName('viewbinds')
    .setDescription('List all Roblox group rank role binds in this server')
].map(cmd => cmd.toJSON());

const rest = new REST({ version: '10' }).setToken(TOKEN);

function generateCode() {
  const words = ['apple', 'orbit', 'brick', 'cloud', 'tiger', 'pixel', 'river', 'spark', 'lunar', 'frost'];
  return Array.from({ length: 5 }, () => words[Math.floor(Math.random() * words.length)]).join(' ');
}

// Helper: Sync roles & nickname for a guild member
async function syncMember(guild, member, verifiedRecord) {
  const notes = [];

  // Refresh latest Roblox username
  const userRes = await axios.get(`https://users.roblox.com/v1/users/${verifiedRecord.robloxId}`);
  const latestUsername = userRes.data.name || verifiedRecord.username;

  if (latestUsername !== verifiedRecord.username) {
    verifiedRecord.username = latestUsername;
    await verifiedRecord.save();
  }

  // Verified base role
  const verifiedRole = guild.roles.cache.find(r => r.name === VERIFIED_ROLE_NAME);
  if (verifiedRole) {
    await member.roles.add(verifiedRole).catch(() =>
      notes.push(`Could not add **${VERIFIED_ROLE_NAME}** role (check role hierarchy).`)
    );
  }

  // Group rank binds
  const binds = await RoleBind.find({ guildId: guild.id });
  if (binds.length > 0) {
    const groupsRes = await axios.get(
      `https://groups.roblox.com/v2/users/${verifiedRecord.robloxId}/groups/roles`
    );
    const userGroups = groupsRes.data.data || [];

    for (const bind of binds) {
      const targetRole = guild.roles.cache.get(bind.roleId);
      if (!targetRole) continue;

      const membership = userGroups.find(g => g.group.id === bind.groupId);
      const rank = membership ? membership.role.rank : 0;

      if (rank >= bind.minRank) {
        await member.roles.add(targetRole).catch(() =>
          notes.push(`Missing permission to assign ${targetRole.name}.`)
        );
      } else if (member.roles.cache.has(targetRole.id)) {
        await member.roles.remove(targetRole).catch(() =>
          notes.push(`Missing permission to remove ${targetRole.name}.`)
        );
      }
    }
  }

  // Nickname sync
  await member.setNickname(latestUsername).catch(() =>
    notes.push('Could not update nickname (check bot role position/owner status).')
  );

  return { latestUsername, notes };
}

client.once('ready', async () => {
  console.log(`Logged in as ${client.user.tag}!`);
  try {
    await mongoose.connect(MONGO_URI);
    console.log('Connected to MongoDB!');
  } catch (err) {
    console.error('MongoDB connection error:', err);
  }

  try {
    await rest.put(Routes.applicationCommands(CLIENT_ID), { body: commands });
    console.log('Slash commands registered!');
  } catch (error) {
    console.error('Failed to register commands:', error);
  }
});

client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;

  // /verify
  if (interaction.commandName === 'verify') {
    const username = interaction.options.getString('username');
    await interaction.deferReply({ ephemeral: true });

    try {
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
        .setDescription(
          `Found **${robloxUser.name}** (\`${robloxUser.id}\`).\n\n` +
          `1. Open your Roblox Profile **About / Bio**.\n` +
          `2. Paste this code and save:\n\`\`\`\n${code}\n\`\`\`\n` +
          `3. Run \`/done\` here.`
        );

      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Error contacting Roblox API.');
    }
  }

  // /done
  if (interaction.commandName === 'done') {
    const pending = pendingVerifications.get(interaction.user.id);
    if (!pending) {
      return interaction.reply({ content: '❌ Run `/verify` first.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });

    try {
      const profileRes = await axios.get(`https://users.roblox.com/v1/users/${pending.robloxId}`);
      const bio = profileRes.data.description || '';

      if (!bio.includes(pending.code)) {
        return interaction.editReply(
          `❌ Code \`${pending.code}\` not found in **${pending.username}**'s bio yet.`
        );
      }

      const saved = await VerifiedUser.findOneAndUpdate(
        { discordId: interaction.user.id },
        { robloxId: pending.robloxId, username: pending.username },
        { upsert: true, new: true }
      );
      pendingVerifications.delete(interaction.user.id);

      const { latestUsername, notes } = await syncMember(interaction.guild, interaction.member, saved);
      const noteText = notes.length ? `\n${notes.map(n => `• ${n}`).join('\n')}` : '';
      await interaction.editReply(`✅ Verified as **${latestUsername}**!${noteText}`);
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Error completing verification.');
    }
  }

  // /update
  if (interaction.commandName === 'update') {
    const targetUser = interaction.options.getUser('member') || interaction.user;
    if (
      targetUser.id !== interaction.user.id &&
      !interaction.member.permissions.has(PermissionFlagsBits.ManageRoles)
    ) {
      return interaction.reply({ content: '❌ You need Manage Roles permission to update others.', ephemeral: true });
    }

    await interaction.deferReply({ ephemeral: true });
    const record = await VerifiedUser.findOne({ discordId: targetUser.id });
    if (!record) {
      return interaction.editReply(`❌ **${targetUser.username}** is not verified yet.`);
    }

    try {
      const targetMember = await interaction.guild.members.fetch(targetUser.id);
      const { latestUsername, notes } = await syncMember(interaction.guild, targetMember, record);
      const noteText = notes.length ? `\n${notes.map(n => `• ${n}`).join('\n')}` : '';
      await interaction.editReply(`🔄 Updated **${latestUsername}**!${noteText}`);
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Could not sync roles/nickname.');
    }
  }

  // /unverify
  if (interaction.commandName === 'unverify') {
    await interaction.deferReply({ ephemeral: true });
    const deleted = await VerifiedUser.findOneAndDelete({ discordId: interaction.user.id });
    if (!deleted) {
      return interaction.editReply('ℹ️ You do not have a linked Roblox account.');
    }
    await interaction.editReply(`🗑️ Unlinked **${deleted.username}** from your Discord account.`);
  }

  // /whois
  if (interaction.commandName === 'whois') {
    const target = interaction.options.getUser('member') || interaction.user;
    await interaction.deferReply();

    const record = await VerifiedUser.findOne({ discordId: target.id });
    if (!record) {
      return interaction.editReply(`❓ **${target.username}** has not linked a Roblox account.`);
    }

    try {
      const [userRes, thumbRes] = await Promise.all([
        axios.get(`https://users.roblox.com/v1/users/${record.robloxId}`),
        axios.get(
          `https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${record.robloxId}&size=150x150&format=Png&isCircular=false`
        )
      ]);

      const createdDate = new Date(userRes.data.created);
      const joinedUnix = Math.floor(createdDate.getTime() / 1000);
      const avatarUrl = thumbRes.data.data?.[0]?.imageUrl || null;

      const embed = new EmbedBuilder()
        .setColor(0x2ECC71)
        .setTitle(`${userRes.data.name}`)
        .setURL(`https://www.roblox.com/users/${record.robloxId}/profile`)
        .setAuthor({ name: target.tag, iconURL: target.displayAvatarURL() })
        .addFields(
          { name: 'Roblox ID', value: `\`${record.robloxId}\``, inline: true },
          { name: 'Account Created', value: `<t:${joinedUnix}:R>`, inline: true }
        );

      if (avatarUrl) embed.setThumbnail(avatarUrl);
      await interaction.editReply({ embeds: [embed] });
    } catch (err) {
      console.error(err);
      await interaction.editReply('⚠️ Failed to load Roblox profile details.');
    }
  }

  // /bind
  if (interaction.commandName === 'bind') {
    const groupId = interaction.options.getInteger('group_id');
    const minRank = interaction.options.getInteger('min_rank');
    const role = interaction.options.getRole('role');

    await RoleBind.findOneAndUpdate(
      { guildId: interaction.guild.id, roleId: role.id },
      { guildId: interaction.guild.id, groupId, minRank, roleId: role.id },
      { upsert: true, new: true }
    );

    await interaction.reply({
      content: `🔗 Bound Roblox Group \`${groupId}\` (Rank **${minRank}+**) to ${role}.`,
      ephemeral: true
    });
  }

  // /unbind
  if (interaction.commandName === 'unbind') {
    const role = interaction.options.getRole('role');
    const res = await RoleBind.findOneAndDelete({ guildId: interaction.guild.id, roleId: role.id });
    if (!res) {
      return interaction.reply({ content: `ℹ️ No role bind found for ${role}.`, ephemeral: true });
    }
    await interaction.reply({ content: `✂️ Removed bind for ${role}.`, ephemeral: true });
  }

  // /viewbinds
  if (interaction.commandName === 'viewbinds') {
    const binds = await RoleBind.find({ guildId: interaction.guild.id });
    if (binds.length === 0) {
      return interaction.reply({ content: 'No role binds set up in this server yet.', ephemeral: true });
    }

    const lines = binds.map(b => `• Group \`${b.groupId}\` | Rank **${b.minRank}+** → <@&${b.roleId}>`);
    const embed = new EmbedBuilder()
      .setColor(0x5865F2)
      .setTitle('Server Role Binds')
      .setDescription(lines.join('\n'));

    await interaction.reply({ embeds: [embed], ephemeral: true });
  }
});

client.login(TOKEN);
