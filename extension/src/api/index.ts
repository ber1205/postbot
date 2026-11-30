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
import { getTrustedDomains, setTrustedDomains } from "~stores"

import { appId } from "~config/config";

/**
 * 本地化改造：不再调用云端登录/平台清单/客户端上报接口。
 * 仅初始化本地可信域，供内容提取功能使用。
 */
export const getHeaders = () => {
  return {
    'Content-Type': 'application/json',
    'App-Id': appId,
  };
};

const initDefaultTrustedDomains = async () => {
  const trustedDomains = await getTrustedDomains();
  if (!trustedDomains) {
    await setTrustedDomains([
      {
        id: crypto.randomUUID(),
        domain: '127.0.0.1',
      },
    ]);
  }
}

export const initPostBot = async () => {
  await initDefaultTrustedDomains();
}
