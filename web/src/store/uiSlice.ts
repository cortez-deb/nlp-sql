import { createSlice, PayloadAction } from "@reduxjs/toolkit";

interface UIState {
  sidebarOpen: boolean;
  activeTab: string;
  notice: { message: string; type: "success" | "error" } | null;
}

const initialState: UIState = {
  sidebarOpen: false,
  activeTab: "Overview",
  notice: null,
};

const uiSlice = createSlice({
  name: "ui",
  initialState,
  reducers: {
    toggleSidebar: (state) => { state.sidebarOpen = !state.sidebarOpen; },
    setSidebarOpen: (state, action: PayloadAction<boolean>) => { state.sidebarOpen = action.payload; },
    setActiveTab: (state, action: PayloadAction<string>) => { state.activeTab = action.payload; state.sidebarOpen = false; },
    setNotice: (state, action: PayloadAction<{ message: string; type: "success" | "error" } | null>) => { state.notice = action.payload; },
    clearNotice: (state) => { state.notice = null; },
  },
});

export const { toggleSidebar, setSidebarOpen, setActiveTab, setNotice, clearNotice } = uiSlice.actions;
export default uiSlice.reducer;
