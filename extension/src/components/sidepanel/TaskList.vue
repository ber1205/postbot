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
    <div class="task-head">
      <a-divider style="font-weight: bold">本地任务</a-divider>
      <Button size="small" @click="loadJobs">刷新</Button>
    </div>

    <div v-if="!jobs.length" class="empty">
      <Empty description="当前 Profile 暂无任务" />
    </div>

    <List v-else itemLayout="horizontal" :dataSource="jobs">
      <template #renderItem="{ item }">
        <ListItem>
          <ListItemMeta>
            <template #title>
              <span class="task-title">{{ item.content_title || item.content_id }}</span>
              <Tag :color="tagColor(item.status)">{{ item.status }}</Tag>
            </template>
            <template #description>
              <span>{{ item.platform }} · {{ formatTime(item.created_at) }}</span>
              <span v-if="item.error_message" class="error">{{ item.error_message }}</span>
            </template>
          </ListItemMeta>
        </ListItem>
      </template>
    </List>

    <p v-if="hint" class="hint">{{ hint }}</p>
  </div>
</template>

<script lang="ts" setup>
  import { ref, onMounted, onUnmounted } from 'vue';
  import 'ant-design-vue/dist/reset.css';
  import { List, ListItem, ListItemMeta, Tag, Button, Empty } from 'ant-design-vue';
  import { loadAgentConfig } from '~agent/config';

  const jobs = ref<any[]>([]);
  const hint = ref('');

  const tagColor = (status: string) => {
    if (status === 'SUCCESS') return 'green';
    if (['FAILED', 'NEEDS_LOGIN'].includes(status)) return 'red';
    if (['NEEDS_MANUAL', 'UNVERIFIED'].includes(status)) return 'orange';
    return 'blue';
  };

  const formatTime = (iso: string) => {
    if (!iso) return '-';
    try {
      return new Date(iso).toLocaleString('zh-CN', { hour12: false });
    } catch {
      return iso;
    }
  };

  const loadJobs = async () => {
    try {
      const config = await loadAgentConfig();
      const response = await fetch(
        `${config.baseUrl}/api/jobs?profile_id=${encodeURIComponent(config.profileId)}&limit=10`
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      jobs.value = data.items || [];
      hint.value = '';
    } catch (error: any) {
      jobs.value = [];
      hint.value = `无法连接本地控制面：${error?.message || error}`;
    }
  };

  let timer: any = null;
  onMounted(() => {
    loadJobs();
    timer = setInterval(loadJobs, 5000);
  });
  onUnmounted(() => {
    if (timer) clearInterval(timer);
  });
</script>

<style scoped>
  .task-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .task-title {
    margin-right: 8px;
  }
  .empty {
    padding: 10px 0;
  }
  .hint {
    font-size: 12px;
    color: #8b93a7;
  }
  .error {
    display: block;
    color: #ff6b6b;
    font-size: 12px;
  }
</style>
