import { createSlice, PayloadAction } from "@reduxjs/toolkit";

export type Company = {
  id: string;
  name: string;
  slug: string;
  active: boolean;
  memory_enabled: boolean;
  catalog_enabled: boolean;
  created_at: string;
};

interface CompaniesState {
  list: Company[];
  selected: Company | null;
  details: Record<string, unknown> | null;
  numbers: Array<{ id: string; phone_id: string; owner_id: string; label?: string; active: boolean }>;
  documents: Array<{ id: string; name: string; status: string; byte_size: number }>;
  reports: Array<{ id: string; file_name: string; question?: string; row_count?: number; byte_size?: number; created_at: string }>;
  memory: { memoryEnabled: boolean; facts: unknown[]; preferences: unknown[]; episodes: unknown[] } | null;
  loading: boolean;
}

const initialState: CompaniesState = {
  list: [],
  selected: null,
  details: null,
  numbers: [],
  documents: [],
  reports: [],
  memory: null,
  loading: false,
};

const companiesSlice = createSlice({
  name: "companies",
  initialState,
  reducers: {
    setCompanies: (state, action: PayloadAction<Company[]>) => { state.list = action.payload; },
    setSelected: (state, action: PayloadAction<Company | null>) => { state.selected = action.payload; },
    setDetails: (state, action: PayloadAction<Record<string, unknown> | null>) => { state.details = action.payload; },
    setNumbers: (state, action: PayloadAction<CompaniesState["numbers"]>) => { state.numbers = action.payload; },
    setDocuments: (state, action: PayloadAction<CompaniesState["documents"]>) => { state.documents = action.payload; },
    setReports: (state, action: PayloadAction<CompaniesState["reports"]>) => { state.reports = action.payload; },
    setMemory: (state, action: PayloadAction<CompaniesState["memory"]>) => { state.memory = action.payload; },
    setLoading: (state, action: PayloadAction<boolean>) => { state.loading = action.payload; },
  },
});

export const { setCompanies, setSelected, setDetails, setNumbers, setDocuments, setReports, setMemory, setLoading } = companiesSlice.actions;
export default companiesSlice.reducer;
