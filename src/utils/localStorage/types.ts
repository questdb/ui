/*******************************************************************************
 *     ___                  _   ____  ____
 *    / _ \ _   _  ___  ___| |_|  _ \| __ )
 *   | | | | | | |/ _ \/ __| __| | | |  _ \
 *   | |_| | |_| |  __/\__ \ |_| |_| | |_) |
 *    \__\_\\__,_|\___||___/\__|____/|____/
 *
 *  Copyright (c) 2014-2019 Appsicle
 *  Copyright (c) 2019-2022 QuestDB
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *  http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 ******************************************************************************/

export enum StoreKey {
  RELEASE_TYPE = "RELEASE_TYPE",
  OAUTH_PROMPT = "oauth.prompt",
  OAUTH_REDIRECT_COUNT = "oauth.redirect.count",
  OAUTH_RETURN_PARAMS = "oauth.return.params",
  OAUTH_STATE = "oauth.state",
  PKCE_CODE_VERIFIER = "pkce.code.verifier",
  QUERY_TEXT = "query.text",
  EDITOR_LINE = "editor.line",
  EDITOR_COL = "editor.col",
  EDITOR_SPLITTER_BASIS = "splitter.editor.basis",
  RESULTS_SPLITTER_BASIS = "splitter.results.basis",
  // Stored in sessionStorage: reloading one tab must not switch its login method.
  LOGIN_METHOD = "auth.login.method",
  REST_TOKEN = "rest.token",
  BASIC_AUTH_HEADER = "basic.auth.header",
  AUTO_REFRESH_TABLES = "auto.refresh.tables",
  AUTO_REFRESH_QUERY_ACTIVITY = "auto.refresh.queryActivity",
  SSO_USERNAME = "sso.username",
  SSO_SESSION_ACTIVE = "sso.session.active",
  LEFT_PANEL_STATE = "left.panel.state",
  TABS_PANEL_INCLUDE_CLOSED = "tabs.panel.includeClosed",
  TABS_PANEL_VIEW_MODE = "tabs.panel.viewMode",
  TABS_PANEL_SORT_ORDER = "tabs.panel.sortOrder",
  TABS_PANEL_EXPANDED_FOLDERS = "tabs.panel.expandedFolders",
  EXAMPLE_DASHBOARD_AUTO_OPENED = "tabs.panel.exampleAutoOpened",
  AI_ASSISTANT_SETTINGS = "ai.assistant.settings",
  // Stored in sessionStorage: each tab talks to its own agent or API model.
  AI_TAB_MODEL_CHOICE = "ai.assistant.tabModelChoice",
  AI_CHAT_PANEL_WIDTH = "ai.chat.panel.width",
  LOCAL_AGENT_INVITE_DISMISSED = "ai.localAgent.inviteDismissed",
  AGENT_PROMO_SEEN = "ai.agentPromo.seen",
  CLIENT_ID = "client.id",
  NOTEBOOK_ONBOARDING = "notebook.onboarding",
  RUN_WITH_SELECTION = "editor.runWithSelection",
  CAPITALIZE_KEYWORDS_ON_FORMAT = "editor.capitalizeKeywordsOnFormat",
  MAX_COLUMN_WIDTH = "grid.maxColumnWidth",
  THEME_PREFERENCE = "appearance.themePreference",
}
