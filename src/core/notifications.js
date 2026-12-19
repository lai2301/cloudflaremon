/**
 * Notification System for Cloudflare Heartbeat Monitor
 * Handles all notification channels and alert routing
 */

import notificationsConfig from '../../config/notifications.json';
import { appendAlert, cleanupAlerts } from './alertStore.js';

/**
 * Normalize severity: convert to lowercase, default to 'warning' if null/undefined/non-string
 */
export function normaliseSeverity(sev) {
  return (typeof sev === 'string' ? sev : 'warning').toLowerCase();
}

// Telegram legacy Markdown (parse_mode: 'Markdown') treats _ * ` [ as special.
// Escape them in untrusted fields to prevent link/format injection.
export function escapeTelegramMarkdown(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/([_*`\[])/g, '\\$1');
}

export function isHttpsUrl(u) {
  try {
    const parsed = new URL(u);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

const HEADER_ALLOW_LIST = new Set([
  'authorization', 'content-type', 'x-api-key', 'x-auth-token', 'user-agent',
]);

export function sanitiseHeaders(headers) {
  const out = {};
  if (!headers || typeof headers !== 'object') return out;
  for (const [k, v] of Object.entries(headers)) {
    if (HEADER_ALLOW_LIST.has(String(k).toLowerCase()) && typeof v === 'string') {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Render a template string with variables
 */
function renderTemplate(template, variables) {
  if (!template) return template;
  
  let rendered = template;
  for (const [key, value] of Object.entries(variables)) {
    const regex = new RegExp(`{{${key}}}`, 'g');
    rendered = rendered.replace(regex, value || '');
  }
  return rendered;
}

/**
 * Get emoji for event type
 */
function getEmoji(eventType) {
  const emojis = {
    down: '🔴',
    up: '🟢',
    degraded: '🟡'
  };
  return emojis[eventType] || '⚪';
}

/**
 * Get color for event type
 */
function getColor(eventType) {
  const colors = {
    down: { discord: 15158332, slack: 'danger' },  // Red
    up: { discord: 3066993, slack: 'good' },       // Green
    degraded: { discord: 15844367, slack: 'warning' } // Orange
  };
  return colors[eventType] || { discord: 8421504, slack: '#808080' }; // Gray
}

/**
 * Prepare template variables
 */
function prepareVariables(eventType, serviceData) {
  return {
    emoji: getEmoji(eventType),
    eventType: eventType.toUpperCase(),
    serviceName: serviceData.serviceName || serviceData.serviceId,
    serviceId: serviceData.serviceId,
    lastSeen: serviceData.lastSeen || 'Never',
    timestamp: new Date(serviceData.timestamp).toLocaleString(),
    timestampISO: new Date().toISOString()
  };
}

/**
 * Build the alert object shape for a service status-change event.
 * Pure function — no KV access. Used both by the legacy storeServiceAlert
 * and the batched cron path in checkAndSendNotifications.
 */
function buildServiceAlertPayload(eventType, serviceData) {
  const timestamp = new Date().toISOString();
  const alertId = `alert:${Date.now()}:${Math.random().toString(36).substr(2, 9)}`;

  const severityMap = {
    'down': 'critical',
    'up': 'info',
    'degraded': 'warning'
  };

  const titleMap = {
    'down': `Service Down: ${serviceData.serviceName}`,
    'up': `Service Recovered: ${serviceData.serviceName}`,
    'degraded': `Service Degraded: ${serviceData.serviceName}`
  };

  const messageMap = {
    'down': `${serviceData.serviceName} is not responding. Last seen: ${serviceData.lastSeen ? new Date(serviceData.lastSeen).toLocaleString() : 'Never'}`,
    'up': `${serviceData.serviceName} has recovered and is now operational.`,
    'degraded': `${serviceData.serviceName} is experiencing degraded performance.`
  };

  return {
    id: alertId,
    title: titleMap[eventType] || `Service Status Change: ${serviceData.serviceName}`,
    message: messageMap[eventType] || `Status changed to ${serviceData.status}`,
    severity: severityMap[eventType] || 'info',
    source: 'heartbeat-monitor',
    timestamp,
    read: false,
    serviceId: serviceData.serviceId,
    status: serviceData.status
  };
}

/**
 * Store service status change as a dashboard alert.
 * Used by the public /api/alert endpoint for one-off appends.
 * The cron loop uses the batched path in checkAndSendNotifications instead.
 */
async function storeServiceAlert(env, eventType, serviceData) {
  const alert = buildServiceAlertPayload(eventType, serviceData);
  await appendAlert(env, alert);
  console.log(`Stored dashboard alert: ${alert.title}`);
}

export async function checkAndSendNotifications(env, currentResults, monitorData, servicesConfig) {
  if (!notificationsConfig.enabled) {
    return;
  }

  try {
    // Get previous status from KV
    const previousStatusJson = await env.HEARTBEAT_LOGS.get('notifications:previous_status');
    const previousStatus = previousStatusJson ? JSON.parse(previousStatusJson) : {};

    const now = Date.now();
    const cooldownMs = (notificationsConfig.settings.cooldownMinutes || 5) * 60 * 1000;

    // Collect alert payloads in-memory; write them in one batch at the end.
    // This reduces recent:alerts KV ops from 2N (read+write per service) to 2
    // (one read + one write) when multiple services flip state in the same cron tick.
    const collected = [];

    for (const result of currentResults) {
      const serviceId = result.serviceId;
      const currentState = result.status;
      const previousEntry = previousStatus[serviceId];
      const previousState = previousEntry?.status || 'unknown';
      const lastAlertTime = previousEntry?.lastAlert || 0;

      const statusChanged = currentState !== previousState && previousState !== 'unknown';
      const cooldownPassed = (now - lastAlertTime) > cooldownMs;

      // Always update tracked status so dedup state never gets stuck.
      // lastAlert is only bumped when we actually send.
      if (!previousEntry) {
        previousStatus[serviceId] = { status: currentState, lastAlert: 0 };
      } else {
        previousStatus[serviceId].status = currentState;
      }

      // A rejected Telegram request must not consume the only transition.
      // Retry only that channel while the same state persists.
      const retryTelegram = previousEntry?.pendingTelegram === currentState;
      if (statusChanged) delete previousStatus[serviceId].pendingTelegram;
      if ((!statusChanged && !retryTelegram) || !cooldownPassed) continue;

      let eventType = null;
      if (currentState === 'down') eventType = 'down';
      else if (currentState === 'up') eventType = 'up';           // covers down->up AND degraded->up
      else if (currentState === 'degraded') eventType = 'degraded';

      if (!eventType) continue;

      const serviceConfig = servicesConfig.services.find(s => s.id === serviceId);
      const telegramFailed = await sendNotifications(env, eventType, result, serviceConfig, retryTelegram);
      if (telegramFailed) previousStatus[serviceId].pendingTelegram = currentState;
      else delete previousStatus[serviceId].pendingTelegram;

      if (!retryTelegram) collected.push(buildServiceAlertPayload(eventType, result));
      previousStatus[serviceId].lastAlert = now;
    }

    // One read-merge-write for all collected alerts (batched).
    if (collected.length > 0) {
      const raw = await env.HEARTBEAT_LOGS.get('recent:alerts');
      const existing = raw ? JSON.parse(raw) : [];
      // Reverse collected so the first-detected event ends up first in the list
      // after prepending (newest-first ordering matches appendAlert behaviour).
      const merged = [...collected.reverse(), ...existing];
      const trimmed = cleanupAlerts(merged);
      await env.HEARTBEAT_LOGS.put('recent:alerts', JSON.stringify(trimmed));
      console.log(`Stored ${collected.length} dashboard alert(s) in one batch write`);
    }

    // Save updated status
    await env.HEARTBEAT_LOGS.put('notifications:previous_status', JSON.stringify(previousStatus));
  } catch (error) {
    console.error('Error in notification system:', error);
  }
}

/**
 * Send notifications to all enabled channels
 */
async function sendNotifications(env, eventType, serviceData, serviceConfig = null, retryTelegram = false) {
  // Start with globally enabled channels that support this event type
  let enabledChannels = notificationsConfig.channels.filter(
    ch => ch.enabled && ch.events.includes(eventType) && (!retryTelegram || ch.type === 'telegram')
  );

  // Apply per-service notification filtering if configured
  if (serviceConfig?.notifications) {
    const serviceNotifConfig = serviceConfig.notifications;
    
    // Check if notifications are enabled for this service
    if (serviceNotifConfig.enabled === false) {
      console.log(`Notifications disabled for service: ${serviceConfig.id}`);
      return;
    }

    // Filter by service-specific channels if configured
    if (serviceNotifConfig.channels && serviceNotifConfig.channels.length > 0) {
      enabledChannels = enabledChannels.filter(ch => 
        serviceNotifConfig.channels.includes(ch.type)
      );
    }

    // Filter by service-specific events if configured
    if (serviceNotifConfig.events && serviceNotifConfig.events.length > 0) {
      if (!serviceNotifConfig.events.includes(eventType)) {
        console.log(`Event '${eventType}' not configured for service: ${serviceConfig.id}`);
        return;
      }
    }
  }

  if (enabledChannels.length === 0) {
    console.log(`No enabled channels found for service: ${serviceData.serviceId}, event: ${eventType}`);
    return;
  }

  console.log(`Sending notifications for ${serviceData.serviceId} (${eventType}) to ${enabledChannels.length} channel(s): ${enabledChannels.map(ch => ch.type).join(', ')}`);

  const promises = enabledChannels.map(channel => 
    sendChannelNotification(env, channel, eventType, serviceData)
  );

  const outcomes = await Promise.allSettled(promises);
  return outcomes.some((outcome, i) => enabledChannels[i].type === 'telegram' &&
    (outcome.status === 'rejected' || outcome.value === false));
}

/**
 * Send notification to a specific channel
 */
async function sendChannelNotification(env, channel, eventType, serviceData) {
  try {
    switch (channel.type) {
      case 'discord':
        await sendDiscordNotification(env, channel, eventType, serviceData);
        break;
      case 'slack':
        await sendSlackNotification(env, channel, eventType, serviceData);
        break;
      case 'telegram':
        return await sendTelegramNotification(env, channel, eventType, serviceData);
      case 'email':
        await sendEmailNotification(env, channel, eventType, serviceData);
        break;
      case 'webhook':
        await sendWebhookNotification(env, channel, eventType, serviceData);
        break;
      case 'pushover':
        await sendPushoverNotification(env, channel, eventType, serviceData);
        break;
      case 'pagerduty':
        await sendPagerDutyNotification(env, channel, eventType, serviceData);
        break;
      default:
        console.warn(`Unknown notification channel type: ${channel.type}`);
    }
  } catch (error) {
    // Transport errors may contain the bot URL.
    console.error(`Error sending ${channel.type} notification`);
    return false;
  }
}

/**
 * Get credential from environment variables
 */
function getCredential(env, channel, key) {
  // Try environment variable first (format: NOTIFICATION_CHANNELNAME_KEY)
  const envKey = `NOTIFICATION_${channel.name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${key.toUpperCase()}`;
  return env[envKey] || channel.config[key];
}

/**
 * Send Discord notification
 */
async function sendDiscordNotification(env, channel, eventType, serviceData) {
  const webhookUrl = getCredential(env, channel, 'webhookUrl');
  if (!webhookUrl) {
    console.error('Discord webhook URL not configured');
    return;
  }

  const variables = prepareVariables(eventType, serviceData);
  const colors = getColor(eventType);
  const template = notificationsConfig.templates?.discord || {};
  
  // Render template fields
  const fields = (template.fields || []).map(field => ({
    name: renderTemplate(field.name, variables),
    value: renderTemplate(field.value, variables),
    inline: field.inline
  }));

  const embed = {
    title: renderTemplate(template.title, variables) || `${variables.emoji} Service ${variables.eventType}: ${variables.serviceName}`,
    description: renderTemplate(template.description, variables) || `Service **${variables.serviceName}** is now **${eventType}**`,
    color: colors.discord,
    fields: fields.length > 0 ? fields : [
      { name: 'Service ID', value: serviceData.serviceId, inline: true },
      { name: 'Status', value: variables.eventType, inline: true },
      { name: 'Last Seen', value: variables.lastSeen, inline: false },
      { name: 'Timestamp', value: variables.timestamp, inline: false }
    ],
    footer: { text: template.footer || 'Cloudflare Heartbeat Monitor' },
    timestamp: variables.timestampISO
  };

  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [embed] })
  });
}

/**
 * Send Slack notification
 */
async function sendSlackNotification(env, channel, eventType, serviceData) {
  const webhookUrl = getCredential(env, channel, 'webhookUrl');
  if (!webhookUrl) {
    console.error('Slack webhook URL not configured');
    return;
  }

  const variables = prepareVariables(eventType, serviceData);
  const colors = getColor(eventType);
  const template = notificationsConfig.templates?.slack || {};
  
  // Convert emoji to Slack format
  const slackEmoji = {
    '🔴': ':red_circle:',
    '🟢': ':large_green_circle:',
    '🟡': ':large_orange_circle:'
  }[variables.emoji] || ':white_circle:';
  
  variables.emoji = slackEmoji;
  
  // Render template fields
  const fields = (template.fields || []).map(field => ({
    title: renderTemplate(field.title, variables),
    value: renderTemplate(field.value, variables),
    short: field.short
  }));
  
  const payload = {
    text: renderTemplate(template.text, variables) || `${slackEmoji} Service Alert: ${variables.serviceName}`,
    attachments: [{
      color: colors.slack,
      fields: fields.length > 0 ? fields : [
        { title: 'Service', value: variables.serviceName, short: true },
        { title: 'Status', value: variables.eventType, short: true },
        { title: 'Service ID', value: serviceData.serviceId, short: true },
        { title: 'Last Seen', value: variables.lastSeen, short: true }
      ],
      footer: template.footer || 'Cloudflare Heartbeat Monitor',
      ts: Math.floor(Date.now() / 1000)
    }]
  };

  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

/**
 * Send Telegram notification
 */
async function sendTelegramNotification(env, channel, eventType, serviceData) {
  const botToken = getCredential(env, channel, 'botToken');
  const chatId = getCredential(env, channel, 'chatId');
  
  if (!botToken || !chatId) {
    console.error('Telegram bot token or chat ID not configured');
    return false;
  }

  const variables = prepareVariables(eventType, serviceData);
  const template = notificationsConfig.templates?.telegram || {};
  
  const message = renderTemplate(template.message, variables) ||
    `${variables.emoji} *Service ${variables.eventType}*\n\n` +
    `*Service:* ${escapeTelegramMarkdown(variables.serviceName)}\n` +
    `*Status:* ${variables.eventType}\n` +
    `*Last Seen:* ${escapeTelegramMarkdown(variables.lastSeen)}\n` +
    `*Time:* ${variables.timestamp}`;

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const response = await fetch(url, {
    signal: AbortSignal.timeout(8000),
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'Markdown'
    })
  });
  if (!response.ok || (await response.json()).ok !== true) {
    console.error(`Telegram rejected heartbeat notification (HTTP ${response.status})`);
    return false;
  }
  return true;
}

/**
 * Send Email notification via Mailgun
 */
async function sendEmailNotification(env, channel, eventType, serviceData) {
  const provider = channel.config.provider;
  if (provider !== 'mailgun') {
    console.warn('Only Mailgun email provider is currently supported');
    return;
  }

  const apiKey = getCredential(env, channel, 'apiKey');
  const domain = getCredential(env, channel, 'domain');
  const from = channel.config.from;
  const to = channel.config.to;

  if (!apiKey || !domain || !from || !to) {
    console.error('Mailgun configuration incomplete');
    return;
  }

  const variables = prepareVariables(eventType, serviceData);
  const template = notificationsConfig.templates?.email || {};

  const subject = renderTemplate(template.subject, variables) || 
    `[${variables.eventType}] ${variables.serviceName} - Heartbeat Monitor Alert`;
  const text = renderTemplate(template.body, variables) ||
    `Service: ${variables.serviceName}\n` +
    `Status: ${variables.eventType}\n` +
    `Service ID: ${serviceData.serviceId}\n` +
    `Last Seen: ${variables.lastSeen}\n` +
    `Timestamp: ${variables.timestamp}`;

  const formData = new FormData();
  formData.append('from', from);
  formData.append('to', to.join(','));
  formData.append('subject', subject);
  formData.append('text', text);

  const url = `https://api.mailgun.net/v3/${domain}/messages`;
  await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + btoa(`api:${apiKey}`)
    },
    body: formData
  });
}

/**
 * Send custom webhook notification
 */
async function sendWebhookNotification(env, channel, eventType, serviceData) {
  const url = getCredential(env, channel, 'url');
  if (!url) {
    console.error('Webhook URL not configured');
    return;
  }

  if (!isHttpsUrl(url)) {
    console.error(`Webhook channel ${channel.name}: url is not https`);
    return;
  }

  const payload = {
    event: eventType,
    service: {
      id: serviceData.serviceId,
      name: serviceData.serviceName,
      status: serviceData.status
    },
    lastSeen: serviceData.lastSeen,
    timestamp: serviceData.timestamp
  };

  // Build headers, replacing tokens from env if available
  const headers = {
    'Content-Type': 'application/json',
    ...sanitiseHeaders(channel.config?.headers)
  };

  // Replace authorization token if available in env
  const authToken = getCredential(env, channel, 'authToken');
  if (authToken && headers.Authorization) {
    headers.Authorization = headers.Authorization.replace('YOUR_TOKEN', authToken);
  }

  await fetch(url, {
    method: channel.config.method || 'POST',
    headers: headers,
    body: JSON.stringify(payload)
  });
}

/**
 * Send Pushover notification
 */
async function sendPushoverNotification(env, channel, eventType, serviceData) {
  const userKey = getCredential(env, channel, 'userKey');
  const apiToken = getCredential(env, channel, 'apiToken');

  if (!userKey || !apiToken) {
    console.error('Pushover user key or API token not configured');
    return;
  }

  const variables = prepareVariables(eventType, serviceData);
  const template = notificationsConfig.templates?.pushover || {};

  const priority = eventType === 'down' ? 1 : 0;
  const message = renderTemplate(template.message, variables) || 
    `Service ${variables.serviceName} is ${variables.eventType}`;
  const title = renderTemplate(template.title, variables) || 
    'Heartbeat Monitor Alert';
  
  const formData = new FormData();
  formData.append('token', apiToken);
  formData.append('user', userKey);
  formData.append('message', message);
  formData.append('title', title);
  formData.append('priority', priority);

  await fetch('https://api.pushover.net/1/messages.json', {
    method: 'POST',
    body: formData
  });
}

/**
 * Send PagerDuty notification
 */
async function sendPagerDutyNotification(env, channel, eventType, serviceData) {
  const routingKey = getCredential(env, channel, 'routingKey');
  if (!routingKey) {
    console.error('PagerDuty routing key not configured');
    return;
  }

  const variables = prepareVariables(eventType, serviceData);
  const template = notificationsConfig.templates?.pagerduty || {};

  const summary = renderTemplate(template.summary, variables) || 
    `Service ${variables.serviceName} is ${eventType}`;
  const severity = template.severity || (eventType === 'down' ? 'critical' : 'info');

  const event = {
    routing_key: routingKey,
    event_action: eventType === 'down' ? 'trigger' : 'resolve',
    dedup_key: `heartbeat-${serviceData.serviceId}`,
    payload: {
      summary: summary,
      severity: severity,
      source: 'cloudflare-heartbeat-monitor',
      custom_details: {
        service_id: serviceData.serviceId,
        service_name: serviceData.serviceName,
        last_seen: variables.lastSeen,
        status: eventType
      }
    }
  };

  await fetch('https://events.pagerduty.com/v2/enqueue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event)
  });
}

/**
 * Send custom alert from external tools
 */
export async function sendCustomAlert(env, alertData) {
  if (!notificationsConfig.enabled) {
    console.log('Notifications are disabled');
    return;
  }

  // Map severity to event type for color coding
  const severityMap = {
    'critical': 'down',
    'error': 'down',
    'warning': 'degraded',
    'info': 'up',
    'ok': 'up'
  };

  const eventType = severityMap[normaliseSeverity(alertData.severity)] || 'degraded';
  
  // Prepare service data format expected by notification functions
  const serviceData = {
    serviceId: alertData.source || 'external-alert',
    serviceName: alertData.title,
    status: alertData.status || alertData.severity,
    lastSeen: new Date().toISOString(),
    timestamp: Date.now(),
    alertData: alertData  // Pass through full alert data
  };

  // Get enabled channels for external alerts
  let enabledChannels;
  let channelValidationErrors = [];
  
  // If specific channels are requested in the payload, use only those
  if (alertData.channels && alertData.channels.length > 0) {
    const requestedChannels = alertData.channels.map(c => c.toLowerCase());
    
    // Validate each requested channel
    for (const requestedChannel of alertData.channels) {
      const channelLower = requestedChannel.toLowerCase();
      const found = notificationsConfig.channels.find(ch => 
        ch.type.toLowerCase() === channelLower || ch.name.toLowerCase() === channelLower
      );
      
      if (!found) {
        channelValidationErrors.push(`Channel '${requestedChannel}' not found in configuration`);
      } else if (!found.enabled) {
        channelValidationErrors.push(`Channel '${requestedChannel}' is disabled`);
      } else if (found.config && found.config.externalAlerts === false) {
        channelValidationErrors.push(`Channel '${requestedChannel}' does not accept external alerts`);
      }
    }
    
    // Filter for enabled channels
    enabledChannels = notificationsConfig.channels.filter(ch => {
      if (!ch.enabled) return false;
      
      // Check if channel supports external alerts
      if (ch.config && ch.config.externalAlerts === false) return false;
      
      // Check if this channel type is in the requested list
      return requestedChannels.includes(ch.type.toLowerCase()) || 
             requestedChannels.includes(ch.name.toLowerCase());
    });
    
    console.log(`Using channels specified in payload: ${alertData.channels.join(', ')}`);
  } else {
    // Default behavior: filter by event type and severity
    enabledChannels = notificationsConfig.channels.filter(ch => {
      if (!ch.enabled) return false;
      
      // Check if channel supports external alerts
      if (ch.config && ch.config.externalAlerts === false) return false;
      
      // Map alert severity to our event types
      return ch.events.includes(eventType);
    });
  }

  // Return validation errors if any
  if (channelValidationErrors.length > 0) {
    console.warn('Channel validation errors:', channelValidationErrors);
    return {
      success: false,
      errors: channelValidationErrors,
      availableChannels: notificationsConfig.channels
        .filter(ch => ch.enabled)
        .map(ch => ({ type: ch.type, name: ch.name }))
    };
  }
  
  if (enabledChannels.length === 0) {
    const message = alertData.channels && alertData.channels.length > 0
      ? `No matching enabled channels found for requested: ${alertData.channels.join(', ')}`
      : `No enabled channels for alert severity: ${alertData.severity}`;
    
    console.log(message);
    return {
      success: false,
      errors: [message],
      availableChannels: notificationsConfig.channels
        .filter(ch => ch.enabled)
        .map(ch => ({ type: ch.type, name: ch.name }))
    };
  }

  console.log(`Sending custom alert "${alertData.title}" to ${enabledChannels.length} channel(s): ${enabledChannels.map(ch => ch.type).join(', ')}`);

  // Send to each channel
  const promises = enabledChannels.map(async (channel) => {
    try {
      await sendCustomAlertToChannel(env, channel, alertData, eventType, serviceData);
    } catch (error) {
      console.error(`Error sending custom alert to ${channel.type}:`, error);
    }
  });

  await Promise.allSettled(promises);
  
  return {
    success: true,
    channelsSent: enabledChannels.map(ch => ch.type)
  };
}

/**
 * Send custom alert to a specific channel
 */
async function sendCustomAlertToChannel(env, channel, alertData, eventType, serviceData) {
  const variables = {
    emoji: getEmoji(eventType),
    title: alertData.title,
    message: alertData.message,
    severity: alertData.severity,
    source: alertData.source,
    status: alertData.status,
    timestamp: new Date().toLocaleString(),
    timestampISO: new Date().toISOString()
  };

  // Add labels as variables
  if (alertData.labels) {
    for (const [key, value] of Object.entries(alertData.labels)) {
      variables[key] = value;
    }
  }

  const colors = getColor(eventType);
  const template = notificationsConfig.templates?.[`${channel.type}_external`] || 
                   notificationsConfig.templates?.[channel.type] || {};

  switch (channel.type) {
    case 'discord':
      await sendDiscordCustomAlert(env, channel, variables, colors, template, alertData);
      break;
    case 'slack':
      await sendSlackCustomAlert(env, channel, variables, colors, template, alertData);
      break;
    case 'telegram':
      await sendTelegramCustomAlert(env, channel, variables, template, alertData);
      break;
    case 'email':
      await sendEmailCustomAlert(env, channel, variables, template, alertData);
      break;
    case 'webhook':
      await sendWebhookCustomAlert(env, channel, alertData);
      break;
    case 'pushover':
      await sendPushoverCustomAlert(env, channel, variables, template, alertData);
      break;
    case 'pagerduty':
      await sendPagerDutyCustomAlert(env, channel, variables, template, alertData);
      break;
    default:
      console.warn(`Channel type ${channel.type} not supported for custom alerts`);
  }
}

/**
 * Send custom alert to Discord
 */
async function sendDiscordCustomAlert(env, channel, variables, colors, template, alertData) {
  const webhookUrl = getCredential(env, channel, 'webhookUrl');
  if (!webhookUrl) {
    console.error('Discord webhook URL not configured');
    return;
  }

  const fields = [
    { name: 'Source', value: alertData.source || 'External', inline: true },
    { name: 'Severity', value: alertData.severity, inline: true }
  ];

  if (alertData.status) {
    fields.push({ name: 'Status', value: alertData.status, inline: true });
  }

  if (alertData.count) {
    fields.push({
      name: 'Alert Count',
      value: `🔥 Firing: ${alertData.count.firing} | ✅ Resolved: ${alertData.count.resolved}`,
      inline: false
    });
  }

  // Add custom labels
  if (alertData.labels && Object.keys(alertData.labels).length > 0) {
    for (const [key, value] of Object.entries(alertData.labels)) {
      if (key !== 'alertname' && key !== 'severity') {
        fields.push({ name: key, value: String(value), inline: true });
      }
    }
  }

  const embed = {
    title: `${variables.emoji} ${alertData.title}`,
    description: alertData.message,
    color: colors.discord,
    fields: fields,
    footer: { text: `Source: ${alertData.source || 'External Alert'}` },
    timestamp: variables.timestampISO
  };

  if (alertData.generatorURL || alertData.annotations?.imageUrl) {
    embed.url = alertData.generatorURL;
  }

  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [embed] })
  });
}

/**
 * Send custom alert to Slack
 */
async function sendSlackCustomAlert(env, channel, variables, colors, template, alertData) {
  const webhookUrl = getCredential(env, channel, 'webhookUrl');
  if (!webhookUrl) {
    console.error('Slack webhook URL not configured');
    return;
  }

  const slackEmoji = {
    '🔴': ':red_circle:',
    '🟢': ':large_green_circle:',
    '🟡': ':large_orange_circle:'
  }[variables.emoji] || ':white_circle:';

  const fields = [
    { title: 'Source', value: alertData.source || 'External', short: true },
    { title: 'Severity', value: alertData.severity, short: true }
  ];

  if (alertData.status) {
    fields.push({ title: 'Status', value: alertData.status, short: true });
  }

  const payload = {
    text: `${slackEmoji} ${alertData.title}`,
    attachments: [{
      color: colors.slack,
      text: alertData.message,
      fields: fields,
      footer: `Source: ${alertData.source || 'External Alert'}`,
      ts: Math.floor(Date.now() / 1000)
    }]
  };

  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
}

/**
 * Send custom alert to Telegram
 */
async function sendTelegramCustomAlert(env, channel, variables, template, alertData) {
  const botToken = getCredential(env, channel, 'botToken');
  const chatId = getCredential(env, channel, 'chatId');
  
  if (!botToken || !chatId) {
    console.error('Telegram bot token or chat ID not configured');
    return;
  }

  let message = `${variables.emoji} *${escapeTelegramMarkdown(alertData.title)}*\n\n`;
  message += `${escapeTelegramMarkdown(alertData.message)}\n\n`;
  message += `*Source:* ${escapeTelegramMarkdown(alertData.source || 'External')}\n`;
  message += `*Severity:* ${escapeTelegramMarkdown(alertData.severity)}\n`;
  if (alertData.status) {
    message += `*Status:* ${escapeTelegramMarkdown(alertData.status)}\n`;
  }
  message += `*Time:* ${variables.timestamp}`;

  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'Markdown'
    })
  });
}

/**
 * Send custom alert to Email
 */
async function sendEmailCustomAlert(env, channel, variables, template, alertData) {
  const provider = channel.config.provider;
  if (provider !== 'mailgun') {
    console.warn('Only Mailgun email provider is currently supported');
    return;
  }

  const apiKey = getCredential(env, channel, 'apiKey');
  const domain = getCredential(env, channel, 'domain');
  const from = channel.config.from;
  const to = channel.config.to;

  if (!apiKey || !domain || !from || !to) {
    console.error('Mailgun configuration incomplete');
    return;
  }

  const subject = `[${alertData.severity.toUpperCase()}] ${alertData.title}`;
  let text = `Alert from ${alertData.source || 'External System'}\n\n`;
  text += `Title: ${alertData.title}\n`;
  text += `Severity: ${alertData.severity}\n`;
  if (alertData.status) {
    text += `Status: ${alertData.status}\n`;
  }
  text += `\n${alertData.message}\n`;
  text += `\nTime: ${variables.timestamp}`;

  const formData = new FormData();
  formData.append('from', from);
  formData.append('to', to.join(','));
  formData.append('subject', subject);
  formData.append('text', text);

  const url = `https://api.mailgun.net/v3/${domain}/messages`;
  await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': 'Basic ' + btoa(`api:${apiKey}`)
    },
    body: formData
  });
}

/**
 * Send custom alert to Webhook
 */
async function sendWebhookCustomAlert(env, channel, alertData) {
  const url = getCredential(env, channel, 'url');
  if (!url) {
    console.error('Webhook URL not configured');
    return;
  }

  if (!isHttpsUrl(url)) {
    console.error(`Webhook channel ${channel.name}: url is not https`);
    return;
  }

  const headers = {
    'Content-Type': 'application/json',
    ...sanitiseHeaders(channel.config?.headers)
  };

  const authToken = getCredential(env, channel, 'authToken');
  if (authToken && headers.Authorization) {
    headers.Authorization = headers.Authorization.replace('YOUR_TOKEN', authToken);
  }

  await fetch(url, {
    method: channel.config.method || 'POST',
    headers: headers,
    body: JSON.stringify(alertData)
  });
}

/**
 * Send custom alert to Pushover
 */
async function sendPushoverCustomAlert(env, channel, variables, template, alertData) {
  const userKey = getCredential(env, channel, 'userKey');
  const apiToken = getCredential(env, channel, 'apiToken');

  if (!userKey || !apiToken) {
    console.error('Pushover user key or API token not configured');
    return;
  }

  const priorityMap = { critical: 1, error: 1, warning: 0, info: -1 };
  const priority = priorityMap[normaliseSeverity(alertData.severity)] || 0;

  const formData = new FormData();
  formData.append('token', apiToken);
  formData.append('user', userKey);
  formData.append('message', alertData.message);
  formData.append('title', alertData.title);
  formData.append('priority', priority);

  await fetch('https://api.pushover.net/1/messages.json', {
    method: 'POST',
    body: formData
  });
}

/**
 * Send custom alert to PagerDuty
 */
async function sendPagerDutyCustomAlert(env, channel, variables, template, alertData) {
  const routingKey = getCredential(env, channel, 'routingKey');
  if (!routingKey) {
    console.error('PagerDuty routing key not configured');
    return;
  }

  const event = {
    routing_key: routingKey,
    event_action: alertData.status === 'resolved' ? 'resolve' : 'trigger',
    dedup_key: `custom-alert-${alertData.source}-${alertData.title}`.replace(/[^a-zA-Z0-9-]/g, '-'),
    payload: {
      summary: alertData.title,
      severity: alertData.severity === 'critical' ? 'critical' : 
                alertData.severity === 'error' ? 'error' : 
                alertData.severity === 'warning' ? 'warning' : 'info',
      source: alertData.source || 'external-alert',
      custom_details: {
        message: alertData.message,
        labels: alertData.labels,
        annotations: alertData.annotations
      }
    }
  };

  await fetch('https://events.pagerduty.com/v2/enqueue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(event)
  });
}

/**
 * Test notification (exported for API endpoint)
 */
export async function testNotification(env, channelType, eventType = 'down') {
  if (!notificationsConfig.enabled) {
    throw new Error('Notifications are disabled in config');
  }

  // Find the channel
  const channel = notificationsConfig.channels.find(ch => ch.type === channelType);
  if (!channel) {
    throw new Error(`Channel type '${channelType}' not found in config`);
  }

  if (!channel.enabled) {
    throw new Error(`Channel '${channel.name}' is disabled`);
  }

  // Create test service data
  const testServiceData = {
    serviceId: 'test-service',
    serviceName: 'Test Notification Service',
    status: eventType,
    lastSeen: new Date().toISOString(),
    timestamp: Date.now()
  };

  // Send test notification
  await sendChannelNotification(env, channel, eventType, testServiceData);

  return {
    success: true,
    channel: channel.name,
    type: channel.type,
    event: eventType
  };
}

