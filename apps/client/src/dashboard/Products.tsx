import { useState, useRef, useCallback, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useApi } from '../lib/api';
import { useMoney } from '../lib/useMoney';
import type { Product, ProductType } from '../types';
import Spinner from '../components/shared/Spinner';
import Badge from '../components/shared/Badge';
import Button from '../components/shared/Button';
import Modal from '../components/shared/Modal';
import { Input, Textarea } from '../components/shared/Input';
import PlanLimitBanner from '../components/shared/PlanLimitBanner';
import MoveButtons from '../components/shared/MoveButtons';
import { useReorder } from '../lib/reorder';
import { useDragReorder } from '../lib/dragReorder';


// ── Color presets ─────────────────────────────────────────────────────────────

const COLOR_PRESETS: { name: string; hex: string }[] = [
  { name: 'Black',       hex: '#000000' },
  { name: 'White',       hex: '#ffffff' },
  { name: 'Grey',        hex: '#9ca3af' },
  { name: 'Navy',        hex: '#1e3a5f' },
  { name: 'Royal Blue',  hex: '#2563eb' },
  { name: 'Sky Blue',    hex: '#38bdf8' },
  { name: 'Teal',        hex: '#14b8a6' },
  { name: 'Forest Green',hex: '#166534' },
  { name: 'Lime',        hex: '#84cc16' },
  { name: 'Yellow',      hex: '#eab308' },
  { name: 'Orange',      hex: '#f97316' },
  { name: 'Red',         hex: '#ef4444' },
  { name: 'Hot Pink',    hex: '#ec4899' },
  { name: 'Purple',      hex: '#7c3aed' },
  { name: 'Brown',       hex: '#78350f' },
  { name: 'Beige',       hex: '#d4b896' },
];

/** Best-effort name for an arbitrary hex code picked from the wheel. */
function hexToClosestName(hex: string): string {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  let best = COLOR_PRESETS[0];
  let bestDist = Infinity;
  for (const p of COLOR_PRESETS) {
    const pr = parseInt(p.hex.slice(1, 3), 16);
    const pg = parseInt(p.hex.slice(3, 5), 16);
    const pb = parseInt(p.hex.slice(5, 7), 16);
    const dist = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
    if (dist < bestDist) { bestDist = dist; best = p; }
  }
  return best.name;
}

// ── helpers ─────────────────────────────────────────────────────────────────

// ── constants ────────────────────────────────────────────────────────────────

const PRESET_CATEGORIES = [
  'Other',
  'Clothing & Apparel',
  'Shoes & Footwear',
  'Bags & Accessories',
  'Jewelry',
  'Beauty & Skincare',
  'Hair Care & Products',
  'Health & Wellness',
  'Candles & Fragrance',
  'Home & Decor',
  'Kitchen & Dining',
  'Food & Beverages',
  'Art & Prints',
  'Books & Stationery',
  'Electronics & Tech',
  'Toys & Games',
  'Baby & Kids',
  'Sports & Fitness',
  'Pet Supplies',
  'Plants & Garden',
  'Digital Downloads',
];

const SIZE_PRESETS = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'];

// ── Tooltip ──────────────────────────────────────────────────────────────────

function Tooltip({ text }: { text: string }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative inline-flex items-center">
      <button
        type="button"
        onMouseEnter={() => setShow(true)}
        onMouseLeave={() => setShow(false)}
        onClick={() => setShow((v) => !v)}
        className="flex h-4 w-4 items-center justify-center rounded-full border border-slate-300 text-[10px] font-bold text-slate-400 hover:border-slate-500 hover:text-slate-600"
        aria-label="Help"
      >
        ?
      </button>
      {show && (
        <div className="absolute left-5 top-0 z-50 w-52 rounded-lg border border-slate-200 bg-white p-2.5 text-xs leading-relaxed text-slate-600 shadow-lg">
          {text}
        </div>
      )}
    </div>
  );
}

// ── types ────────────────────────────────────────────────────────────────────

interface ImageEntry { key: string; url: string }

interface VariantEntry {
  option_type: 'size' | 'color' | 'custom';
  name: string;
  option_name?: string;
  color_hex?: string;
}

interface ProductFormState {
  name: string;
  description: string;
  price_cents: number;
  category: string;       // the selected preset value (or 'Other')
  category_custom: string; // value when 'Other' is selected
  stock_quantity: number | null;
  is_active: boolean;
  type: ProductType;
  imageEntries: ImageEntry[];
  // variants
  sizes: string[];             // e.g. ['S', 'M', 'L']
  customSizeInput: string;
  colors: { name: string; hex: string }[];
  colorNameInput: string;
  colorHexInput: string;
  customOptionName: string;
  customOptionValues: string[];
  /** How many of the custom option's values the customer picks (1 = the usual single choice) */
  customPickCount: number;
  customOptionInput: string;
}

const emptyForm: ProductFormState = {
  name: '',
  description: '',
  price_cents: 0,
  category: '',
  category_custom: '',
  stock_quantity: null,
  is_active: true,
  type: 'physical',
  imageEntries: [],
  sizes: [],
  customSizeInput: '',
  colors: [],
  colorNameInput: '',
  colorHexInput: '#000000',
  customOptionName: '',
  customOptionValues: [],
  customPickCount: 1,
  customOptionInput: '',
};

// convert form variants to API shape
function formToVariants(form: ProductFormState): VariantEntry[] {
  const result: VariantEntry[] = [];
  form.sizes.forEach((s) => result.push({ option_type: 'size', name: s }));
  form.colors.forEach((c) => result.push({ option_type: 'color', name: c.name, color_hex: c.hex }));
  if (form.customOptionName && form.customOptionValues.length > 0) {
    form.customOptionValues.forEach((v) =>
      result.push({ option_type: 'custom', name: v, option_name: form.customOptionName })
    );
  }
  return result;
}

function variantsToForm(
  variants: { option_type: string; name: string; option_name?: string | null; color_hex?: string | null }[]
): Partial<ProductFormState> {
  const sizes = variants.filter((v) => v.option_type === 'size').map((v) => v.name);
  const colors = variants
    .filter((v) => v.option_type === 'color')
    .map((v) => ({ name: v.name, hex: v.color_hex ?? '#000000' }));
  const customVars = variants.filter((v) => v.option_type === 'custom');
  const customOptionName = customVars[0]?.option_name ?? '';
  const customOptionValues = customVars.map((v) => v.name);
  return { sizes, colors, customOptionName, customOptionValues };
}

// ── Media Library Picker ──────────────────────────────────────────────────────

interface MediaItem { key: string; url: string; source: 'product' | 'ai'; label: string }

function MediaLibraryPicker({
  currentKeys,
  onSelect,
  onClose,
}: {
  currentKeys: string[];
  onSelect: (item: MediaItem) => void;
  onClose: () => void;
}) {
  const api = useApi();
  const { data, isLoading } = useQuery({
    queryKey: ['media-library'],
    queryFn: () => api.get<{ items: MediaItem[] }>('/ai-photos/media'),
    staleTime: 30_000,
  });

  const items = data?.items ?? [];

  return (
    <div className="rounded-xl border border-slate-200 bg-white shadow-lg">
      <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
        <span className="text-sm font-semibold text-slate-800">Media library</span>
        <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700">✕</button>
      </div>
      <div className="max-h-64 overflow-y-auto p-3">
        {isLoading ? (
          <div className="flex h-24 items-center justify-center"><Spinner size="sm" /></div>
        ) : items.length === 0 ? (
          <p className="text-center text-xs text-slate-400 py-8">No saved images yet. Upload or generate AI photos first.</p>
        ) : (
          <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
            {items.map((item) => {
              const selected = currentKeys.includes(item.key);
              return (
                <button
                  key={item.key}
                  type="button"
                  title={item.label}
                  onClick={() => !selected && onSelect(item)}
                  disabled={selected}
                  className={`relative aspect-square overflow-hidden rounded-lg border-2 transition-all ${
                    selected
                      ? 'border-blue-500 opacity-60 cursor-default'
                      : 'border-transparent hover:border-blue-400 cursor-pointer'
                  }`}
                >
                  <img src={item.url} alt={item.label} className="h-full w-full object-cover" />
                  {selected && (
                    <div className="absolute inset-0 flex items-center justify-center bg-blue-500/20">
                      <span className="text-lg text-blue-600">✓</span>
                    </div>
                  )}
                  {item.source === 'ai' && (
                    <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/50 px-1 pb-0.5">
                      <span className="text-[8px] font-bold text-white">AI</span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ── AI Photo panel (inline, reused from wizard) ──────────────────────────────

const STYLE_SWATCHES: Record<string, string> = {
  studio: 'linear-gradient(135deg, #f5f5f5, #d4d4d4)',
  lifestyle: 'linear-gradient(135deg, #d6c2a3, #8b6f4e)',
  outdoor: 'linear-gradient(135deg, #8bc48a, #3f6b3a)',
  marble: 'linear-gradient(135deg, #e8e8e8, #b8b8c0)',
  gradient: 'linear-gradient(135deg, #ff7eb3, #6a82fb)',
  wood: 'linear-gradient(135deg, #c89b6d, #6b4423)',
};

const PRODUCT_CATEGORIES_AI = [
  'Clothing & Apparel', 'Bags & Accessories', 'Skincare & Beauty',
  'Food & Beverage', 'Candles & Home Decor', 'Jewelry',
  'Electronics', 'Books & Art', 'Health & Wellness', 'Toys & Games', 'Other',
];

type AiStage = 'upload' | 'describe' | 'style-select' | 'generating' | 'preview';

function AiPhotoPanel({ productId, productName, onUnlocked }: {
  productId: string; productName?: string; onUnlocked: () => void;
}) {
  const api = useApi();
  const [stage, setStage] = useState<AiStage>('upload');
  const [error, setError] = useState<string | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [cutoutUrl, setCutoutUrl] = useState<string | null>(null);
  const [isFree, setIsFree] = useState(false);
  const [productDesc, setProductDesc] = useState(productName ?? '');
  const [productCat, setProductCat] = useState('');
  const [styles, setStyles] = useState<{ id: string; name: string }[]>([]);
  const [isLoadingStyles, setIsLoadingStyles] = useState(false);
  const [selectedStyle, setSelectedStyle] = useState<string | null>(null);
  const [generationId, setGenerationId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [isUnlocking, setIsUnlocking] = useState(false);
  const [unlocked, setUnlocked] = useState(false);

  async function handleUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null); setIsUploading(true);
    try {
      const formData = new FormData();
      formData.append('image', file);
      formData.append('product_id', productId);
      const res = await api.post<{ sessionId: string; cutoutImageUrl: string; isFree: boolean }>('/ai-photos/sessions', formData);
      setSessionId(res.sessionId); setCutoutUrl(res.cutoutImageUrl); setIsFree(res.isFree);
      setStage('describe');
    } catch (err) { setError(err instanceof Error ? err.message : 'Upload failed'); }
    finally { setIsUploading(false); }
  }

  async function handleContinue() {
    if (!productDesc.trim()) return;
    setIsLoadingStyles(true); setError(null);
    try {
      const res = await api.get<{ styles: { id: string; name: string }[] }>('/ai-photos/styles');
      setStyles(res.styles); setStage('style-select');
    } catch (err) { setError(err instanceof Error ? err.message : 'Could not load styles'); }
    finally { setIsLoadingStyles(false); }
  }

  async function generate(withFeedback?: string) {
    if (!sessionId || !selectedStyle) return;
    setError(null); setIsGenerating(true); setStage('generating');
    try {
      const res = await api.post<{ generationId: string; previewImageUrl: string }>('/ai-photos/generate', {
        sessionId, style: selectedStyle,
        productDescription: productDesc.trim(),
        productCategory: productCat || undefined,
        feedback: withFeedback || undefined,
      });
      setGenerationId(res.generationId); setPreviewUrl(res.previewImageUrl); setStage('preview');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Generation failed'); setStage('style-select');
    } finally { setIsGenerating(false); }
  }

  async function handleUnlock() {
    if (!sessionId || !generationId) return;
    setError(null); setIsUnlocking(true);
    try {
      await api.post('/ai-photos/unlock', { sessionId, generationId });
      setUnlocked(true); onUnlocked();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unlock failed';
      setError(/payment/i.test(msg) ? 'Add a payment method in Settings to unlock additional AI photos.' : msg);
    } finally { setIsUnlocking(false); }
  }

  // suppress unused warning
  void isFree;

  return (
    <div className="rounded-lg border border-purple-200 bg-purple-50/40 p-3">
      <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-purple-700">✨ AI Photo Studio</p>
      {error && <p className="mb-2 text-sm text-red-600">{error}</p>}
      {stage === 'upload' && (
        <label className="block cursor-pointer rounded-lg border border-dashed border-purple-300 bg-white p-4 text-center text-sm text-gray-600 hover:border-purple-400">
          {isUploading ? <span className="text-purple-600">Removing background…</span> : '📸 Upload a product photo to generate AI images'}
          <input type="file" accept="image/*" className="hidden" onChange={handleUpload} disabled={isUploading} />
        </label>
      )}
      {stage === 'describe' && cutoutUrl && (
        <div className="flex flex-col gap-3">
          <div className="flex items-start gap-3">
            <img src={cutoutUrl} alt="Cutout" className="h-16 w-16 shrink-0 rounded-lg border bg-white object-contain" />
            <p className="mt-1 text-xs font-medium text-green-700">✓ Background removed — describe the product so the AI knows what to focus on.</p>
          </div>
          <input type="text" value={productDesc} onChange={(e) => setProductDesc(e.target.value)} placeholder="e.g. black leather crossbody bag, pink crop top" className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gray-900 focus:outline-none focus:ring-1 focus:ring-gray-900" />
          <select value={productCat} onChange={(e) => setProductCat(e.target.value)} className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm">
            <option value="">Category (optional)</option>
            {PRODUCT_CATEGORIES_AI.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <button type="button" onClick={handleContinue} disabled={!productDesc.trim() || isLoadingStyles} className="self-start rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-gray-800 disabled:opacity-40">
            {isLoadingStyles ? 'Loading…' : 'Choose a style →'}
          </button>
        </div>
      )}
      {(stage === 'style-select' || stage === 'generating' || stage === 'preview') && (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <p className="text-xs font-medium text-gray-600">Pick a scene:</p>
            <button type="button" onClick={() => setStage('describe')} className="text-xs text-gray-400 hover:text-gray-600">← Change product</button>
          </div>
          <p className="rounded bg-purple-50 px-2 py-1.5 text-xs text-purple-700"><strong>{productDesc}</strong>{productCat && <span className="text-gray-500"> · {productCat}</span>}</p>
          <div className="grid grid-cols-3 gap-2">
            {styles.map((s) => (
              <button key={s.id} type="button" onClick={() => setSelectedStyle(s.id)} className={`flex flex-col items-center gap-1 rounded-lg border p-2 text-xs transition ${selectedStyle === s.id ? 'border-gray-900 ring-1 ring-gray-900' : 'border-gray-200 hover:border-gray-300'}`}>
                <div className="flex h-12 w-full items-center justify-center rounded text-[10px] font-medium uppercase tracking-wide text-white" style={{ background: STYLE_SWATCHES[s.id] ?? '#6b7280' }}>{s.name}</div>
                <span className="text-gray-700">{s.name}</span>
              </button>
            ))}
          </div>
          <button type="button" onClick={() => generate()} disabled={!selectedStyle || isGenerating} className="self-start rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white transition hover:bg-gray-800 disabled:opacity-40">
            {isGenerating ? 'Generating…' : 'Generate preview'}
          </button>
          {stage === 'generating' && <div className="h-36 w-full animate-pulse rounded-lg bg-gray-200" />}
          {stage === 'preview' && previewUrl && (
            <div className="flex flex-col gap-3">
              <div className="relative">
                <img src={previewUrl} alt="Preview" className="w-full rounded-lg object-cover" />
                <span className="absolute bottom-2 right-2 rounded bg-black/60 px-2 py-1 text-xs text-white">Preview — watermarked</span>
              </div>
              <div className="flex gap-2">
                <input type="text" value={feedback} onChange={(e) => setFeedback(e.target.value)} placeholder="Want changes? e.g. warmer tones" className="flex-1 rounded-lg border border-gray-300 px-3 py-2 text-sm focus:border-gray-900 focus:outline-none" />
                <button type="button" onClick={() => generate(feedback)} disabled={isGenerating} className="rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 disabled:opacity-40">Retry</button>
              </div>
              <button type="button" onClick={handleUnlock} disabled={isUnlocking || unlocked} className="self-start rounded-lg bg-green-600 px-4 py-2 text-sm font-medium text-white hover:bg-green-700 disabled:opacity-40">
                {unlocked ? '✓ Photo saved to product' : isUnlocking ? 'Saving…' : 'Use this photo'}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── SectionLabel helper ───────────────────────────────────────────────────────

function SectionLabel({ label, tooltip }: { label: string; tooltip: string }) {
  return (
    <div className="flex items-center gap-1.5">
      <span className="text-sm font-medium text-slate-700">{label}</span>
      <Tooltip text={tooltip} />
    </div>
  );
}

// ── Main component ────────────────────────────────────────────────────────────

export default function Products() {
  const formatCents = useMoney();
  const api = useApi();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Product | null>(null);
  const [form, setForm] = useState<ProductFormState>(emptyForm);
  const colorWheelRef = useRef<HTMLInputElement>(null);
  const imgDragIndex = useRef<number | null>(null);
  const [imgDragOver, setImgDragOver] = useState<number | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [showMediaLib, setShowMediaLib] = useState(false);

  const move = useReorder<Product>('products', '/products', (d) => (d as { products: Product[] }).products, (d, items) => ({ ...(d as object), products: items }));
  const drag = useDragReorder((from, to) => move(data?.products ?? [], from, to));
  const { data, isLoading, isError } = useQuery({
    queryKey: ['products'],
    queryFn: () => api.get<{ products: Product[] }>('/products'),
  });

  const createMutation = useMutation({
    mutationFn: (body: Record<string, unknown>) => api.post<{ product: Product }>('/products', body),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['products'] }); closeModal(); },
    onError: (err: Error) => setMutationError(err.message),
  });

  const updateMutation = useMutation({
    mutationFn: ({ id, body }: { id: string; body: Record<string, unknown> }) =>
      api.patch<{ product: Product }>(`/products/${id}`, body),
    onSuccess: () => { queryClient.invalidateQueries({ queryKey: ['products'] }); closeModal(); },
    onError: (err: Error) => setMutationError(err.message),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.delete<{ success: boolean }>(`/products/${id}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['products'] }),
  });

  // Set when the form was opened with Duplicate: the name of the product it was copied from
  const [copyOf, setCopyOf] = useState<string | null>(null);

  function openCreate() {
    setCopyOf(null);
    setEditing(null); setForm(emptyForm); setShowAiPanel(false);
    setMutationError(null); setUploadError(null); setModalOpen(true);
  }

  function openEdit(product: Product) {
    try {
      setCopyOf(null);
      setEditing(product);
      const keys = product.image_keys ?? [];
      const urls = product.image_urls ?? [];
      // Keep ALL existing keys; show URL if available, placeholder otherwise
      const imageEntries: ImageEntry[] = keys.slice(0, 20).map((key, i) => ({ key, url: urls[i] ?? '' }));
      const variantForm = variantsToForm(
        (product.variants as Array<{ option_type: string; name: string; option_name?: string | null; color_hex?: string | null }>) ?? []
      );
      const category = product.category ?? '';
      setForm({
        ...emptyForm,
        name: product.name,
        description: product.description ?? '',
        price_cents: product.price_cents,
        category: PRESET_CATEGORIES.includes(category) ? category : (category ? 'Other' : ''),
        category_custom: PRESET_CATEGORIES.includes(category) ? '' : category,
        stock_quantity: product.stock_quantity,
        is_active: product.is_active,
        type: product.type,
        imageEntries,
        customPickCount: product.custom_pick_count ?? 1,
        ...variantForm,
      });
      setMutationError(null); setUploadError(null); setShowAiPanel(false);
      setModalOpen(true);
    } catch (err) {
      console.error('openEdit error:', err);
      // Still open the modal with basic data so user can at least save
      setForm({ ...emptyForm, name: product.name, price_cents: product.price_cents, is_active: product.is_active, type: product.type });
      setModalOpen(true);
    }
  }

  /** A new product that starts as a copy of this one: same price, photos, sizes and colors, so only what differs needs typing */
  function openDuplicate(product: Product) {
    openEdit(product);
    setEditing(null);
    setCopyOf(product.name);
    setForm((f) => ({ ...f, name: `${product.name} (copy)` }));
  }

  function closeModal() {
    setCopyOf(null);
    setModalOpen(false); setEditing(null); setForm(emptyForm);
    setShowAiPanel(false); setShowMediaLib(false); setMutationError(null); setUploadError(null);
  }

  async function handleImageUpload(file: File) {
    setUploading(true);
    setUploadError(null);
    try {
      const res = await api.upload<{ key: string; url: string }>('/uploads', file);
      setForm((prev) => ({ ...prev, imageEntries: [...prev.imageEntries, { key: res.key, url: res.url }] }));
    } catch (err) {
      setUploadError(err instanceof Error ? err.message : 'Upload failed. Please try again.');
    } finally {
      setUploading(false);
    }
  }

  function removeImage(index: number) {
    setForm((prev) => ({ ...prev, imageEntries: prev.imageEntries.filter((_, i) => i !== index) }));
  }

  const reorderImages = useCallback((from: number, to: number) => {
    setForm((prev) => {
      const next = [...prev.imageEntries];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return { ...prev, imageEntries: next };
    });
  }, []);

  function toggleSize(size: string) {
    setForm((prev) => ({
      ...prev,
      sizes: prev.sizes.includes(size) ? prev.sizes.filter((s) => s !== size) : [...prev.sizes, size],
    }));
  }

  function addCustomSize() {
    setForm((prev) => {
      const s = prev.customSizeInput.trim();
      if (!s || prev.sizes.includes(s)) return prev;
      return { ...prev, sizes: [...prev.sizes, s], customSizeInput: '' };
    });
  }

  function addColor() {
    setForm((prev) => {
      const name = prev.colorNameInput.trim();
      if (!name) return prev;
      return { ...prev, colors: [...prev.colors, { name, hex: prev.colorHexInput }], colorNameInput: '', colorHexInput: '#000000' };
    });
  }

  function addCustomValue() {
    setForm((prev) => {
      const v = prev.customOptionInput.trim();
      if (!v || prev.customOptionValues.includes(v)) return prev;
      return { ...prev, customOptionValues: [...prev.customOptionValues, v], customOptionInput: '' };
    });
  }

  function resolvedCategory() {
    return form.category === 'Other' ? form.category_custom : form.category;
  }

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const body = {
      name: form.name,
      description: form.description || null,
      price_cents: form.price_cents,
      category: resolvedCategory() || null,
      stock_quantity: form.stock_quantity,
      is_active: form.is_active,
      type: form.type,
      image_keys: form.imageEntries.map((e) => e.key),
      // Only meaningful with a custom option; never more than the values offered
      custom_pick_count: form.customOptionName.trim() && form.customOptionValues.length > 0 ? Math.min(Math.max(1, form.customPickCount), form.customOptionValues.length) : 1,
      variants: formToVariants(form),
    };
    if (editing) {
      updateMutation.mutate({ id: editing.id, body });
    } else {
      createMutation.mutate(body);
    }
  }

  const isSaving = createMutation.isPending || updateMutation.isPending;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-slate-900">Products</h1>
        <Button onClick={openCreate}>Add product</Button>
      </div>
      <PlanLimitBanner />

      {isLoading ? (
        <div className="flex h-64 items-center justify-center"><Spinner size="lg" /></div>
      ) : isError ? (
        <div className="rounded-lg bg-red-50 p-4 text-sm text-red-700">Failed to load products.</div>
      ) : !data?.products.length ? (
        <div className="rounded-lg border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
          No products yet. Add your first product to get started.
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-left text-slate-500">
              <tr>
                <th className="w-8 px-2 py-3" aria-label="Order" />
                <th className="px-4 py-3 font-medium">Product</th>
                <th className="px-4 py-3 font-medium">Category</th>
                <th className="px-4 py-3 font-medium">Price</th>
                <th className="px-4 py-3 font-medium">Stock</th>
                <th className="px-4 py-3 font-medium">Status</th>
                <th className="px-4 py-3 font-medium">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.products.map((p, i) => (
                <tr key={p.id} {...drag.rowProps(i)} className={`border-t border-slate-100 ${drag.over === i ? 'bg-violet-50' : ''}`}>
                  <td className="px-2"><MoveButtons index={i} count={data.products.length} label={p.name} onMove={(delta) => move(data.products, i, i + delta)} drag={drag.handleProps(i)} /></td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-3">
                      {p.image_urls?.[0] ? (
                        <img src={p.image_urls[0]} alt={p.name} className="h-10 w-10 rounded object-cover" />
                      ) : (
                        <div className="h-10 w-10 rounded bg-slate-100" />
                      )}
                      <span className="font-medium text-slate-900">{p.name}</span>
                    </div>
                  </td>
                  <td className="px-4 py-3 text-slate-700">{p.category ?? '-'}</td>
                  <td className="px-4 py-3 text-slate-700">{formatCents(p.price_cents)}</td>
                  <td className="px-4 py-3 text-slate-700">{p.stock_quantity ?? '-'}</td>
                  <td className="px-4 py-3">
                    <Badge tone={p.is_active ? 'success' : 'default'}>{p.is_active ? 'Active' : p.plan_hidden ? 'Hidden by plan' : 'Inactive'}</Badge>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex gap-2">
                      <Button size="sm" variant="secondary" onClick={() => openEdit(p)}>Edit</Button>
                      <Button size="sm" variant="secondary" onClick={() => openDuplicate(p)}>Duplicate</Button>
                      <Button size="sm" variant="danger" onClick={() => { if (confirm(`Delete ${p.name}?`)) deleteMutation.mutate(p.id); }}>Delete</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal isOpen={modalOpen} onClose={closeModal} title={editing ? 'Edit product' : copyOf ? 'Duplicate product' : 'Add product'}>
        <form onSubmit={handleSubmit} className="flex flex-col gap-5">
          {copyOf && (
            <p className="rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-900">
              This is a copy of <strong>{copyOf}</strong>. Change what's different, then press Create product. Nothing is saved until you do.
            </p>
          )}

          {/* Name */}
          <Input label="Name" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} required />

          {/* Category */}
          <div className="flex flex-col gap-1.5">
            <SectionLabel
              label="Category"
              tooltip="Choose the category that best fits your product. Select 'Other' if none match and type your own."
            />
            <select
              value={form.category}
              onChange={(e) => setForm((f) => ({ ...f, category: e.target.value, category_custom: '' }))}
              className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
            >
              <option value="">Select a category…</option>
              {PRESET_CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>{cat}</option>
              ))}
            </select>
            {form.category === 'Other' && (
              <input
                type="text"
                value={form.category_custom}
                onChange={(e) => setForm((f) => ({ ...f, category_custom: e.target.value }))}
                placeholder="Type your category…"
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                autoFocus
              />
            )}
          </div>

          {/* Description */}
          <Textarea label="Description" value={form.description} onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))} rows={3} />

          {/* Price + Stock */}
          <div className="grid grid-cols-2 gap-3">
            <Input
              label="Price (USD)" type="number" min={0} step="0.01"
              value={form.price_cents / 100}
              onChange={(e) => setForm((f) => ({ ...f, price_cents: Math.round(Number(e.target.value) * 100) }))}
              required
            />
            <Input
              label="Stock quantity" type="number" min={0}
              value={form.stock_quantity ?? ''}
              onChange={(e) => setForm((f) => ({ ...f, stock_quantity: e.target.value === '' ? null : Number(e.target.value) }))}
            />
          </div>

          {/* Type */}
          <div className="flex flex-col gap-1">
            <label className="text-sm font-medium text-slate-700">Type</label>
            <select value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value as ProductType }))} className="rounded-lg border border-slate-300 px-3 py-2 text-sm">
              <option value="physical">Physical</option>
              <option value="digital">Digital</option>
              <option value="subscription">Subscription</option>
            </select>
          </div>

          {/* ── Sizes ── */}
          <div className="flex flex-col gap-2 rounded-xl border border-slate-200 p-4">
            <SectionLabel
              label="Sizes"
              tooltip="Add the sizes you offer for this product. Click a preset size to toggle it on or off, or type a custom size (like '32x30' or '14K') and press Add."
            />
            {/* Preset chips */}
            <div className="flex flex-wrap gap-2">
              {SIZE_PRESETS.map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => toggleSize(s)}
                  className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
                    form.sizes.includes(s)
                      ? 'border-slate-900 bg-slate-900 text-white'
                      : 'border-slate-300 text-slate-600 hover:border-slate-500'
                  }`}
                >
                  {s}
                </button>
              ))}
            </div>
            {/* Custom size input */}
            <div className="flex gap-2">
              <input
                type="text"
                value={form.customSizeInput}
                onChange={(e) => setForm((f) => ({ ...f, customSizeInput: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomSize(); } }}
                placeholder="Custom size (e.g. 32x30)"
                className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
              />
              <button type="button" onClick={addCustomSize} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50">
                Add
              </button>
            </div>
            {/* Selected non-preset sizes */}
            {form.sizes.filter((s) => !SIZE_PRESETS.includes(s)).length > 0 && (
              <div className="flex flex-wrap gap-2">
                {form.sizes.filter((s) => !SIZE_PRESETS.includes(s)).map((s) => (
                  <span key={s} className="flex items-center gap-1 rounded-full border border-slate-900 bg-slate-900 px-3 py-1 text-xs font-medium text-white">
                    {s}
                    <button type="button" onClick={() => setForm((f) => ({ ...f, sizes: f.sizes.filter((x) => x !== s) }))} className="ml-0.5 text-white/60 hover:text-white">×</button>
                  </span>
                ))}
              </div>
            )}
            {form.sizes.length === 0 && (
              <p className="text-xs text-slate-400">No sizes selected — leave empty if this product has no size options.</p>
            )}
          </div>

          {/* ── Colors ── */}
          <div className="flex flex-col gap-3 rounded-xl border border-slate-200 p-4">
            <SectionLabel
              label="Colors"
              tooltip="Click a swatch to pick a color — the name auto-fills. Edit the name if needed, then click Add."
            />

            {/* Preset swatches */}
            <div className="flex flex-wrap gap-2">
              {COLOR_PRESETS.map((p) => {
                const alreadyAdded = form.colors.some((c) => c.hex === p.hex);
                return (
                  <button
                    key={p.hex}
                    type="button"
                    disabled={alreadyAdded}
                    title={p.name}
                    onClick={() => setForm((f) => ({ ...f, colorHexInput: p.hex, colorNameInput: p.name }))}
                    className={`relative h-7 w-7 rounded-full border-2 transition-transform hover:scale-110 focus:outline-none ${
                      form.colorHexInput === p.hex && form.colorNameInput === p.name
                        ? 'border-slate-900 ring-2 ring-slate-900 ring-offset-1'
                        : 'border-transparent'
                    } ${alreadyAdded ? 'opacity-30 cursor-not-allowed' : ''}`}
                    style={{
                      backgroundColor: p.hex,
                      boxShadow: 'inset 0 0 0 1px rgba(0,0,0,0.15)',
                    }}
                  >
                    {alreadyAdded && (
                      <span className="absolute inset-0 flex items-center justify-center text-[10px] font-bold text-white drop-shadow">✓</span>
                    )}
                  </button>
                );
              })}

              {/* Custom colour wheel */}
              <button
                type="button"
                title="Custom colour…"
                onClick={() => colorWheelRef.current?.click()}
                className="flex h-7 w-7 items-center justify-center rounded-full border-2 border-dashed border-slate-300 text-slate-400 hover:border-slate-500 hover:text-slate-600 transition-colors focus:outline-none"
              >
                <span className="text-[11px] font-bold leading-none">+</span>
              </button>
              <input
                ref={colorWheelRef}
                type="color"
                value={form.colorHexInput}
                onChange={(e) => {
                  const hex = e.target.value;
                  setForm((f) => ({ ...f, colorHexInput: hex, colorNameInput: hexToClosestName(hex) }));
                }}
                className="sr-only"
                tabIndex={-1}
              />
            </div>

            {/* Name + Add row */}
            <div className="flex items-center gap-2">
              {/* Live preview swatch */}
              <span
                className="h-8 w-8 shrink-0 rounded-lg border border-slate-200 shadow-sm"
                style={{ backgroundColor: form.colorHexInput }}
              />
              <input
                type="text"
                value={form.colorNameInput}
                onChange={(e) => setForm((f) => ({ ...f, colorNameInput: e.target.value }))}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addColor(); } }}
                placeholder="Colour name"
                className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
              />
              <button
                type="button"
                onClick={addColor}
                disabled={!form.colorNameInput.trim()}
                className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-40"
              >
                Add
              </button>
            </div>

            {/* Added chips */}
            {form.colors.length > 0 ? (
              <div className="flex flex-wrap gap-2">
                {form.colors.map((c, i) => (
                  <span key={i} className="flex items-center gap-1.5 rounded-full border border-slate-200 bg-white px-3 py-1 text-xs font-medium text-slate-700 shadow-sm">
                    <span className="h-3.5 w-3.5 rounded-full border border-slate-200" style={{ background: c.hex }} />
                    {c.name}
                    <button
                      type="button"
                      onClick={() => setForm((f) => ({ ...f, colors: f.colors.filter((_, j) => j !== i) }))}
                      className="ml-0.5 text-slate-400 hover:text-red-500"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            ) : (
              <p className="text-xs text-slate-400">No colors added — leave empty if this product comes in one color.</p>
            )}
          </div>

          {/* ── Custom option ── */}
          <div className="flex flex-col gap-2 rounded-xl border border-slate-200 p-4">
            <SectionLabel
              label="Custom option"
              tooltip="Add any other variation that isn't size or color — like Material, Scent, Bundle size, or Finish. Name the option, then add its values."
            />
            <input
              type="text"
              value={form.customOptionName}
              onChange={(e) => setForm((f) => ({ ...f, customOptionName: e.target.value }))}
              placeholder="Option name (e.g. Material, Scent, Finish)"
              className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
            />
            {form.customOptionName.trim() && (
              <>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={form.customOptionInput}
                    onChange={(e) => setForm((f) => ({ ...f, customOptionInput: e.target.value }))}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addCustomValue(); } }}
                    placeholder={`Add a ${form.customOptionName} value…`}
                    className="flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm focus:border-slate-900 focus:outline-none focus:ring-1 focus:ring-slate-900"
                  />
                  <button type="button" onClick={addCustomValue} className="rounded-lg border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50">Add</button>
                </div>
                {form.customOptionValues.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {form.customOptionValues.map((v, i) => (
                      <span key={i} className="flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700">
                        {v}
                        <button type="button" onClick={() => setForm((f) => ({ ...f, customOptionValues: f.customOptionValues.filter((_, j) => j !== i) }))} className="text-slate-400 hover:text-red-500">×</button>
                      </span>
                    ))}
                  </div>
                )}
              </>
            )}
            {form.customOptionName.trim() && form.customOptionValues.length > 1 && (
              <label className="flex flex-wrap items-center gap-2 text-sm text-slate-700">
                Customer picks
                <select
                  value={Math.min(form.customPickCount, form.customOptionValues.length)}
                  onChange={(e) => setForm((f) => ({ ...f, customPickCount: Number(e.target.value) }))}
                  className="rounded-lg border border-slate-300 px-2 py-1 text-sm"
                >
                  {Array.from({ length: Math.min(6, form.customOptionValues.length) }, (_, i) => i + 1).map((n) => (
                    <option key={n} value={n}>{n === 1 ? '1 (one choice)' : `${n} different ${form.customOptionName.trim().toLowerCase()}s`}</option>
                  ))}
                </select>
                {form.customPickCount > 1 && <span className="w-full text-xs text-slate-400">Customers must choose exactly {Math.min(form.customPickCount, form.customOptionValues.length)} before they can add it to their cart. Sizes and colors aren't offered on this product, and the price stays the same.</span>}
              </label>
            )}
            {!form.customOptionName.trim() && (
              <p className="text-xs text-slate-400">Optional — leave blank if sizes and colors cover all your options.</p>
            )}
          </div>

          {/* ── Photos ── */}
          <div className="flex flex-col gap-2">
            <SectionLabel
              label="Photos"
              tooltip="The first photo is the main storefront image. Drag to reorder — put your best shot first."
            />
            {form.imageEntries.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {form.imageEntries.map((entry, i) => (
                  <div
                    key={entry.key}
                    draggable
                    onDragStart={() => { imgDragIndex.current = i; }}
                    onDragOver={(e) => { e.preventDefault(); setImgDragOver(i); }}
                    onDrop={() => {
                      if (imgDragIndex.current !== null && imgDragIndex.current !== i) {
                        reorderImages(imgDragIndex.current, i);
                      }
                      imgDragIndex.current = null;
                      setImgDragOver(null);
                    }}
                    onDragEnd={() => { imgDragIndex.current = null; setImgDragOver(null); }}
                    className={`group relative cursor-grab transition-all ${
                      imgDragOver === i ? 'scale-95 opacity-50 ring-2 ring-violet-400 rounded-lg' : ''
                    }`}
                  >
                    {entry.url ? (
                      <img src={entry.url} alt={`Image ${i + 1}`} className="h-20 w-20 rounded-lg border border-slate-200 object-cover" />
                    ) : (
                      <div className="flex h-20 w-20 items-center justify-center rounded-lg border border-slate-200 bg-slate-100 text-xs text-slate-400">photo</div>
                    )}
                    {/* Main image badge */}
                    {i === 0 && (
                      <span className="absolute bottom-1 left-1 rounded bg-black/60 px-1 py-0.5 text-[9px] font-semibold text-white leading-none">
                        Main
                      </span>
                    )}
                    {/* Position number */}
                    {i > 0 && (
                      <span className="absolute bottom-1 left-1 rounded bg-black/40 px-1 py-0.5 text-[9px] font-medium text-white leading-none">
                        {i + 1}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => removeImage(i)}
                      className="absolute -right-1.5 -top-1.5 hidden h-5 w-5 items-center justify-center rounded-full bg-red-500 text-xs text-white group-hover:flex"
                    >×</button>
                  </div>
                ))}
              </div>
            )}
            {form.imageEntries.length > 1 && (
              <p className="text-[11px] text-slate-400">Drag to reorder · first photo is shown on the storefront</p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <label className="cursor-pointer rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
                {uploading ? 'Uploading…' : '+ Upload photo'}
                <input type="file" accept="image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) handleImageUpload(f); }} disabled={uploading} />
              </label>
              <button
                type="button"
                onClick={() => { setShowMediaLib((v) => !v); setShowAiPanel(false); }}
                className="rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
              >
                🖼 From library
              </button>
              {editing && (
                <button
                  type="button"
                  onClick={() => { setShowAiPanel((v) => !v); setShowMediaLib(false); }}
                  className="rounded-lg border border-slate-300 bg-gradient-to-r from-purple-50 to-blue-50 px-3 py-2 text-sm font-medium text-gray-700 hover:from-purple-100 hover:to-blue-100"
                >
                  ✨ Generate AI photo
                </button>
              )}
              {uploading && <Spinner size="sm" />}
            </div>
            {uploadError && <p className="text-sm text-red-600">{uploadError}</p>}
            {showMediaLib && (
              <MediaLibraryPicker
                currentKeys={form.imageEntries.map((e) => e.key)}
                onSelect={(item) => {
                  setForm((prev) => {
                    if (prev.imageEntries.some((e) => e.key === item.key)) return prev;
                    return { ...prev, imageEntries: [...prev.imageEntries, { key: item.key, url: item.url }] };
                  });
                }}
                onClose={() => setShowMediaLib(false)}
              />
            )}
            {editing && showAiPanel && (
              <AiPhotoPanel productId={editing.id} productName={form.name} onUnlocked={() => { queryClient.invalidateQueries({ queryKey: ['products'] }); queryClient.invalidateQueries({ queryKey: ['media-library'] }); setShowAiPanel(false); }} />
            )}
          </div>

          {/* Active */}
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={form.is_active} onChange={(e) => setForm((f) => ({ ...f, is_active: e.target.checked }))} />
            Active
          </label>

          {mutationError && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{mutationError}</p>}

          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={closeModal}>Cancel</Button>
            <Button type="submit" isLoading={isSaving}>{editing ? 'Save changes' : 'Create product'}</Button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
