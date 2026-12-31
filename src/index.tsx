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

import "./styles/_fonts.scss"
import "./styles/main.scss"
import "./utils/monacoInit"
import "./utils/cryptoPolyfill"

import { consumePendingPairFromUrl } from "./utils/mcp/consumePendingPair"

// Stash MCP-pair URL params to sessionStorage before any provider mounts;
// AuthProvider can trigger an OIDC redirect that drops them otherwise.
consumePendingPairFromUrl()

import React from "react"
import ReactDOM from "react-dom"
import { createRoot } from "react-dom/client"
import { Provider } from "react-redux"
import { applyMiddleware, compose, createStore } from "redux"
import { createEpicMiddleware } from "redux-observable"
import { GlobalStyle } from "./theme/global-styles"
import { ThemeCssVariables } from "./theme/css-variables"
import { VendorGlobalStyle } from "./theme/vendor-global-styles"
import {
  createGlobalFadeTransition,
  TransitionDuration,
  ToastContainer,
  TooltipProvider,
} from "./components"
import { ScreenSizeProvider } from "./hooks"
import { rootEpic, rootReducer } from "./store"
import { clearLoginDataOnSessionEnd } from "./store/clearLoginDataOnSessionEnd"
import { StoreAction, StoreShape } from "./types"
import { questClient } from "./utils/questdb/queryClient"
import { isQwpEnabled, loadQwpTransport } from "./utils/questdb/qwp"

import Layout from "./scenes/Layout"
import { LocalStorageProvider } from "./providers/LocalStorageProvider"
import {
  AuthProvider,
  QuestProvider,
  SettingsProvider,
  PosthogProviderWrapper,
  ThemeModeProvider,
} from "./providers"

// Console SQL runs over QWP, and over HTTP where QWP is not available. QWP
// connections authenticate with the credential this tab's HTTP requests carry.
// The QWP client loads beside the console: until it has, SQL goes over HTTP,
// as it does anyway while the first QWP connection opens.
if (isQwpEnabled())
  loadQwpTransport(() => questClient.currentAuthorization()).then(
    (transport) => questClient.setQwpTransport(transport),
    (error: unknown) => {
      console.warn("The QWP client did not load. SQL runs over HTTP.", error)
    },
  )

const epicMiddleware = createEpicMiddleware<
  StoreAction,
  StoreAction,
  StoreShape
>()

const store = createStore(
  rootReducer,
  undefined,
  compose(applyMiddleware(epicMiddleware)),
)

epicMiddleware.run(rootEpic)

clearLoginDataOnSessionEnd(store.dispatch)

const FadeReg = createGlobalFadeTransition("fade-reg", TransitionDuration.REG)

const FadeSlow = createGlobalFadeTransition(
  "fade-slow",
  TransitionDuration.SLOW,
)

createRoot(document.getElementById("root") as HTMLElement).render(
  <ThemeModeProvider>
    <VendorGlobalStyle />
    <ThemeCssVariables />
    <GlobalStyle />
    <TooltipProvider delayDuration={200}>
      <ScreenSizeProvider>
        <Provider store={store}>
          <SettingsProvider>
            <PosthogProviderWrapper>
              <AuthProvider>
                {ReactDOM.createPortal(<ToastContainer />, document.body)}
                <QuestProvider>
                  <LocalStorageProvider>
                    <FadeSlow />
                    <FadeReg />
                    <Layout />
                  </LocalStorageProvider>
                </QuestProvider>
              </AuthProvider>
            </PosthogProviderWrapper>
          </SettingsProvider>
        </Provider>
      </ScreenSizeProvider>
    </TooltipProvider>
  </ThemeModeProvider>,
)
