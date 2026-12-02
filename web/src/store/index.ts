import { configureStore } from "@reduxjs/toolkit";
import uiReducer from "./uiSlice";
import companiesReducer from "./companiesSlice";

export const store = configureStore({
  reducer: {
    ui: uiReducer,
    companies: companiesReducer,
  },
});

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;
