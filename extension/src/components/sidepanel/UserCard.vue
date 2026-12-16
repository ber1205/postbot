/**
 * Copyright (c) 2025-2099 GitCoffee All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 * http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
<template>
  <div>
    <Card hoverable style="width: 100%">
      <template #title>
        <span class="card-title">本地 Agent</span>
      </template>

      <div class="agent-form">
        <label>
          <span>控制面地址</span>
          <Input v-model:value="form.baseUrl" placeholder="http://127.0.0.1:17890" />
        </label>
        <label>
          <span>Profile</span>
          <Input v-model:value="form.profileId" placeholder="A" />
        </label>
        <label>
          <span>Agent Token</span>
          <Input v-model:value="form.token" placeholder="dev-token-A" />
        </label>
        <label class="row">
          <Switch v-model:checked="form.enabled" />
          <span>启用本地 Agent</span>
        </label>

        <Button type="primary" :loading="loading" @click="save">保存并连接</Button>
        <p class="hint">{{ statusText }}</p>

        <div v-if="accounts.length" class="accounts">
          <div v-for="account in accounts" :key="account.id" class="account">
            <span>{{ platformLabel(account.platform) }}</span>
            <Tag :color="statusColor(account.status)">
              {{ statusLabel(account.status) }}
            </Tag>
            <span class="muted">{{ account.display_name || '' }}</span>
          </div>
        </div>
      </div>
    </Card>
  </div>
</template>

<script lang="ts" setup>
  import { reactive, ref, onMounted, onUnmounted } from 'vue';
  import { Card, Input, Switch, Button, Tag } from 'ant-design-vue';
  import { loadAgentConfig, saveAgentConfig } from '~agent/config';

  const form = reactive({
    baseUrl: 'http://127.0.0.1:17890',
    profileId: 'A',
    token: 'dev-token-A',
    enabled: true,
  });

  const loading = ref(false);
  const statusText = ref('未连接控制面');
  const accounts = ref<any[]>([]);

  const load = async () => {
    const config = await loadAgentConfig();
    Object.assign(form, config);
    await refreshStatus();
  };

  const platformLabel = (platform: string) =>
    ({ youtube: 'YouTube', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok' } as Record<string, string>)[platform] || platform;
  const statusLabel = (status: string) =>
    ({
      ONLINE: '已登录',
      NEEDS_LOGIN: '需要登录',
      CHECKING: '检测中',
      CHECK_FAILED: '检测失败',
      UNKNOWN: '未检测',
      OFFLINE: '离线',
    } as Record<string, string>)[status] || status;
  const statusColor = (status: string) => {
    if (status === 'ONLINE') return 'green';
    if (status === 'NEEDS_LOGIN' || status === 'CHECK_FAILED') return 'orange';
    if (status === 'CHECKING') return 'blue';
    return 'default';
  };
  const profileStatusLabel = (status: string) =>
    ({ RUNNING: '浏览器已启动', OFFLINE: '浏览器未启动', STARTING: '浏览器启动中', DISABLED: '已禁用' } as Record<string, string>)[status] || status;

  let timer: any = null;

  const refreshStatus = async () => {
    try {
      const base = form.baseUrl.replace(/\/+$/, '');
      const [profileRes, accountRes] = await Promise.all([
        fetch(`${base}/api/profiles/${form.profileId}`),
        fetch(`${base}/api/accounts?profileId=${encodeURIComponent(form.profileId)}`),
      ]);
      if (!profileRes.ok) throw new Error(`HTTP ${profileRes.status}`);
      const profile = await profileRes.json();
      const accountData = accountRes.ok ? await accountRes.json() : { items: [] };
      accounts.value = accountData.items || [];
      statusText.value = `控制面已连接 · ${profileStatusLabel(profile.status)}`;
    } catch (error: any) {
      accounts.value = [];
      statusText.value = `未连接控制面：${error?.message || error}`;
    }
  };

  const save = async () => {
    loading.value = true;
    try {
      await saveAgentConfig({ ...form });
      await refreshStatus();
    } finally {
      loading.value = false;
    }
  };

  onMounted(async () => {
    await load();
    timer = setInterval(() => { if (form.enabled) void refreshStatus(); }, 5000);
  });
  onUnmounted(() => {
    if (timer) clearInterval(timer);
  });
</script>

<style scoped>
  .card-title {
    font-weight: 600;
  }
  .agent-form {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .agent-form label {
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
    color: #8b93a7;
  }
  .agent-form label.row {
    flex-direction: row;
    align-items: center;
    gap: 8px;
    color: inherit;
    font-size: 13px;
  }
  .hint {
    font-size: 12px;
    color: #8b93a7;
    margin: 0;
  }
  .accounts {
    border-top: 1px dashed rgba(255, 255, 255, 0.12);
    padding-top: 8px;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .account {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
  }
  .muted {
    color: #8b93a7;
  }
</style>
