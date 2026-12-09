import React from "react"
import { Provider } from "react-redux"
import { createStore } from "redux"
import { rootReducer } from "../store"
import { renderComponent } from "./component"

export const renderWithRedux = (element: React.ReactElement) =>
  renderComponent(
    <Provider store={createStore(rootReducer)}>{element}</Provider>,
  )
