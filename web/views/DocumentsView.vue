<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useRouter } from "vue-router";
import { Upload, FileText, ArrowUpRight, Search } from "@lucide/vue";
import { api, errorMessage, formatDate } from "../api";
import type { DocumentInfo, SigningSummary } from "../../shared/types";
const router = useRouter(),
  docs = ref<DocumentInfo[]>([]),
  input = ref<HTMLInputElement>(),
  loading = ref(true),
  uploading = ref(false),
  dragging = ref(false),
  error = ref(""),
  search = ref("");
// The list can show one kind of document at a time; cancelled documents
// appear under All only.
const FILTERS = [
  { id: "all", label: "All", empty: "No documents yet." },
  {
    id: "awaiting",
    label: "Waiting",
    empty: "No documents are waiting for signatures.",
  },
  { id: "completed", label: "Completed", empty: "No completed documents yet." },
  { id: "draft", label: "Drafts", empty: "No drafts." },
] as const;
type Filter = (typeof FILTERS)[number]["id"];
const filter = ref<Filter>("all");
const counts = computed(() => {
  const result: Record<string, number> = { all: docs.value.length };
  for (const doc of docs.value)
    result[doc.status] = (result[doc.status] ?? 0) + 1;
  return result;
});
const filtered = computed(() =>
  docs.value.filter(
    (d) =>
      (filter.value === "all" || d.status === filter.value) &&
      d.name.toLowerCase().includes(search.value.toLowerCase()),
  ),
);
const emptyText = computed(() =>
  search.value
    ? `No documents match “${search.value}”.`
    : FILTERS.find((item) => item.id === filter.value)!.empty,
);
const STATUS_LABELS: Record<string, string> = {
  awaiting: "Awaiting signatures",
  completed: "Completed",
  cancelled: "Cancelled",
};
const statusLabel = (status: string) => STATUS_LABELS[status] ?? "Draft";
function turnText(signing: SigningSummary) {
  if (!signing.current) return "";
  if (signing.current.declined) return `${signing.current.name} declined`;
  if (signing.current.expired)
    return `${signing.current.name}’s link has expired`;
  return `Waiting for ${signing.current.name}`;
}
onMounted(async () => {
  try {
    docs.value = await api("/documents");
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    loading.value = false;
  }
});
async function upload(file?: File) {
  if (!file || uploading.value) return;
  error.value = "";
  dragging.value = false;
  if (
    !file.name.toLowerCase().endsWith(".pdf") ||
    file.size > 25 * 1024 * 1024
  ) {
    error.value = "Choose a PDF smaller than 25 MB.";
    return;
  }
  uploading.value = true;
  try {
    const data = new FormData();
    data.append("file", file);
    const document = await api<DocumentInfo>("/documents", {
      method: "POST",
      body: data,
    });
    await router.push(`/documents/${document.id}`);
  } catch (e) {
    error.value = errorMessage(e);
  } finally {
    uploading.value = false;
    if (input.value) input.value.value = "";
  }
}
</script>
<template>
  <div
    class="page"
    @dragover.prevent="dragging = true"
    @dragleave.self="dragging = false"
    @drop.prevent="upload($event.dataTransfer?.files[0])"
  >
    <header class="page-heading">
      <div>
        <h1>Documents</h1>
        <p>From the first signature to the finished PDF.</p>
      </div>
      <button
        class="button primary"
        :disabled="uploading"
        @click="input?.click()"
      >
        <Upload :size="18" />{{
          uploading ? "Uploading…" : "Upload PDF"
        }}</button
      ><input
        ref="input"
        class="sr-only"
        type="file"
        accept="application/pdf,.pdf"
        aria-label="Upload PDF"
        @change="upload(($event.target as HTMLInputElement).files?.[0])"
      />
    </header>
    <p v-if="error" class="notice error" role="alert">{{ error }}</p>
    <p v-if="uploading" class="notice" role="status">
      Uploading and checking your PDF…
    </p>
    <div v-if="dragging" class="drop-target">Drop your PDF here</div>
    <p v-if="loading" class="loading" role="status">Loading your documents…</p>
    <section v-else-if="!docs.length" class="empty-state">
      <div class="empty-icon"><FileText :size="36" /></div>
      <h2>A signature away from done.</h2>
      <p>
        Start with a PDF. Add your saved signature,<br />or invite someone else
        to sign.
      </p>
      <button
        class="button primary"
        :disabled="uploading"
        @click="input?.click()"
      >
        Upload your first PDF</button
      ><span class="hint">Drop a PDF here · up to 25 MB and 100 pages</span>
    </section>
    <template v-else
      ><div class="list-toolbar">
        <div class="segmented list-filters" role="group" aria-label="Show">
          <button
            v-for="item in FILTERS"
            :key="item.id"
            :class="{ selected: filter === item.id }"
            :aria-pressed="filter === item.id"
            @click="filter = item.id"
          >
            {{ item.label
            }}<span class="filter-count">{{ counts[item.id] ?? 0 }}</span>
          </button>
        </div>
        <label class="search"
          ><Search :size="17" /><span class="sr-only">Search documents</span
          ><input v-model="search" placeholder="Find a document"
        /></label>
      </div>
      <div class="document-list">
        <div class="document-list-heading">
          <span>Document</span><span>Status</span><span>Last updated</span
          ><span></span>
        </div>
        <RouterLink
          v-for="doc in filtered"
          :key="doc.id"
          class="document-row"
          :to="`/documents/${doc.id}`"
          ><div class="document-title">
            <FileText :size="23" />
            <div>
              <strong>{{ doc.name }}</strong
              ><span
                >{{ doc.pages.length }}
                {{ doc.pages.length === 1 ? "page" : "pages" }} ·
                {{ (doc.byteSize / 1024).toFixed(0) }} KB</span
              >
            </div>
          </div>
          <div class="status-cell">
            <span class="status" :class="doc.status">{{
              statusLabel(doc.status)
            }}</span
            ><span v-if="doc.signing" class="signing-progress"
              ><span
                >{{ doc.signing.signed }} of
                {{ doc.signing.total }} signed</span
              ><span
                v-if="doc.signing.current"
                :class="{ expired: doc.signing.current.expired }"
                >{{ turnText(doc.signing) }}</span
              ></span
            >
          </div>
          <span class="document-date">{{ formatDate(doc.updatedAt) }}</span
          ><ArrowUpRight :size="18"
        /></RouterLink>
        <p v-if="!filtered.length" class="no-results">{{ emptyText }}</p>
      </div></template
    >
  </div>
</template>
