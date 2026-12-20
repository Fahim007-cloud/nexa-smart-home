import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ArrowRight,
  Bot,
  Lightbulb,
  Loader2,
  Mic,
  RefreshCw,
  Send,
  Sparkles,
  Square,
  Trash2,
  Volume2,
  VolumeX,
  Zap,
} from 'lucide-react';
import {
  haClient,
  type AiConfig,
  type AiInsights,
  type AiProposalAction,
  type AiSuggestion,
  type AutomationRule,
  type EnergySummary,
} from '../services/homeAssistantService';
import {
  Alert,
  Badge,
  Button,
  Card,
  EmptyState,
  PageIntro,
  Skeleton,
  buttonStyles,
  cn,
} from '../components/ui';

type Tab = 'chat' | 'insights' | 'energy';

const STORAGE_KEY = 'nexa-ai-chat-v1';

const QUICK_PROMPTS = [
  'Which lights are currently ON?',
  'Turn on bedroom light',
  'Is motion detected in my bedroom?',
  'What devices are unavailable?',
  'Show my recent home activities',
  'What automations are currently active?',
];

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  proposals?: AiProposalAction[];
  token?: string | null;
  preview?: AutomationRule;
  warning?: string;
  duplicate?: boolean;
  saved?: boolean;
}

function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function loadMessages(): ChatMessage[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item: any) => item && typeof item.text === 'string' && ['user', 'assistant'].includes(item.role))
      .map((item: any) => ({ id: String(item.id || makeId()), role: item.role, text: item.text }));
  } catch {
    return [];
  }
}

function getSpeechRecognition(): any {
  const w = window as any;
  return w.SpeechRecognition || w.webkitSpeechRecognition || null;
}

function actionLabel(action: AiProposalAction): string {
  if (action.action === 'set_brightness') return `set to ${action.brightness ?? 100}%`;
  if (action.action === 'on') return 'turn on';
  if (action.action === 'off') return 'turn off';
  return 'toggle';
}

function triggerText(rule: AutomationRule): string {
  const trigger: any = rule.trigger;
  if (trigger.type === 'time') return `At ${trigger.time}`;
  const base = trigger.type.replace(/_/g, ' ');
  return trigger.entityName ? `${base}: ${trigger.entityName}` : base;
}

const InsightCard: React.FC<{
  title: string;
  children: React.ReactNode;
  className?: string;
  badge?: string;
  badgeTone?: 'gold' | 'neutral' | 'dark' | 'outline';
}> = ({ title, children, className = '', badge = 'Measured', badgeTone = 'gold' }) => (
  <Card className={cn('min-w-0 p-5', className)}>
    <div className="mb-3 flex items-start justify-between gap-2">
      <h4 className="min-w-0 font-display text-sm font-semibold leading-snug text-white">
        {title}
      </h4>
      <Badge tone={badgeTone} className="shrink-0">
        {badge}
      </Badge>
    </div>
    {children}
  </Card>
);

function EmptyInsight({ children }: { children: React.ReactNode }) {
  return <p className="text-xs leading-relaxed text-white/42">{children}</p>;
}

export const Assistant: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = (): Tab => {
    const queryTab = searchParams.get('tab');
    return queryTab === 'insights' || queryTab === 'energy' ? queryTab : 'chat';
  };
  const [tab, setTabState] = useState<Tab>(initialTab);
  const setTab = (next: Tab) => {
    setTabState(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'chat') nextParams.delete('tab');
    else nextParams.set('tab', next);
    setSearchParams(nextParams, { replace: true });
  };

  const [aiConfig, setAiConfig] = useState<AiConfig | null>(null);

  const [messages, setMessages] = useState<ChatMessage[]>(() => loadMessages());
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autoMode, setAutoMode] = useState(false);
  const [speakEnabled, setSpeakEnabled] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [executingId, setExecutingId] = useState<string | null>(null);
  const recognitionRef = useRef<any>(null);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);

  const [insights, setInsights] = useState<AiInsights | null>(null);
  const [suggestions, setSuggestions] = useState<AiSuggestion[]>([]);
  const [insightsLoading, setInsightsLoading] = useState(false);
  const [insightsError, setInsightsError] = useState<string | null>(null);
  const [haAvailable, setHaAvailable] = useState(true);
  const [observations, setObservations] = useState<string[]>([]);
  const [observationsLoading, setObservationsLoading] = useState(false);
  const [observationsError, setObservationsError] = useState<string | null>(null);

  const [energy, setEnergy] = useState<EnergySummary | null>(null);
  const [energyLoading, setEnergyLoading] = useState(false);
  const [energyError, setEnergyError] = useState<string | null>(null);

  const speechSupported = useMemo(() => Boolean(getSpeechRecognition()), []);
  const speechOutputSupported = useMemo(
    () => typeof window !== 'undefined' && 'speechSynthesis' in window,
    [],
  );

  useEffect(() => {
    haClient
      .getAiConfig()
      .then((config) => setAiConfig(config))
      .catch(() => setAiConfig(null));
  }, []);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(messages));
    } catch {
      // storage full or blocked: chat still works for this session
    }
  }, [messages]);

  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container || (messages.length === 0 && !sending)) return;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    container.scrollTo({ top: container.scrollHeight, behavior: reduceMotion ? 'auto' : 'smooth' });
  }, [messages, sending]);

  useEffect(() => {
    if (tab === 'insights') void loadInsights();
    if (tab === 'energy') void loadEnergy();
  }, [tab]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  async function loadInsights() {
    setInsightsLoading(true);
    setInsightsError(null);
    try {
      const data = await haClient.getAiInsights();
      if (!data) {
        setInsightsError('Could not load insights from the backend.');
        return;
      }
      setInsights(data.insights);
      setSuggestions(data.suggestions || []);
      setHaAvailable(Boolean(data.haAvailable));
    } catch (err: any) {
      setInsightsError(err.message || 'Could not load insights.');
    } finally {
      setInsightsLoading(false);
    }
  }

  async function loadEnergy() {
    setEnergyLoading(true);
    setEnergyError(null);
    try {
      const data = await haClient.getAiEnergy();
      if (!data) {
        setEnergyError('Could not load energy data. Home Assistant may be unreachable.');
        return;
      }
      setEnergy(data);
    } catch (err: any) {
      setEnergyError(err.message || 'Could not load energy data.');
    } finally {
      setEnergyLoading(false);
    }
  }

  async function generateObservations() {
    setObservationsLoading(true);
    setObservationsError(null);
    try {
      const lines = await haClient.getAiObservations();
      setObservations(lines);
    } catch (err: any) {
      setObservationsError(err.message || 'Could not generate AI observations.');
    } finally {
      setObservationsLoading(false);
    }
  }

  function speak(text: string) {
    if (!speakEnabled || !speechOutputSupported) return;
    try {
      window.speechSynthesis.cancel();
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = navigator.language || 'en-US';
      window.speechSynthesis.speak(utterance);
    } catch {
      // speech output is optional
    }
  }

  async function sendMessage(explicitText?: string) {
    const text = (explicitText ?? input).trim();
    if (!text || sending) return;

    setError(null);
    setInput('');

    if (autoMode) {
      await generateAutomation(text);
      return;
    }

    const history = messages
      .filter((message) => message.role === 'user' || message.role === 'assistant')
      .slice(-20)
      .map((message) => ({ role: message.role as 'user' | 'assistant', content: message.text }));

    setMessages((prev) => [...prev, { id: makeId(), role: 'user', text }]);
    setSending(true);

    try {
      const response = await haClient.aiChat([...history, { role: 'user', content: text }]);
      setMessages((prev) => [
        ...prev,
        {
          id: makeId(),
          role: 'assistant',
          text: response.reply,
          proposals: response.proposals?.length ? response.proposals : undefined,
          token: response.token ?? null,
        },
      ]);
      speak(response.reply);
    } catch (err: any) {
      const message = err.message || 'The AI request failed.';
      setError(message);
      setMessages((prev) => [
        ...prev,
        { id: makeId(), role: 'system', text: message },
      ]);
    } finally {
      setSending(false);
    }
  }

  async function generateAutomation(description: string) {
    setMessages((prev) => [...prev, { id: makeId(), role: 'user', text: description }]);
    setSending(true);
    try {
      const result = await haClient.generateAiAutomation(description);
      setMessages((prev) => [
        ...prev,
        {
          id: makeId(),
          role: 'assistant',
          text: 'I prepared this automation preview. It is not saved and not active. Review it, then save it disabled.',
          preview: result.preview,
          warning: result.warning,
          duplicate: result.duplicate,
        },
      ]);
    } catch (err: any) {
      const message = err.message || 'Could not generate the automation.';
      setError(message);
      setMessages((prev) => [...prev, { id: makeId(), role: 'system', text: message }]);
    } finally {
      setSending(false);
    }
  }

  async function confirmProposal(messageId: string, token: string) {
    setExecutingId(messageId);
    setError(null);
    try {
      const results = await haClient.executeAiActions(token);
      const summary = results
        .map((result) => `${result.ok ? 'OK' : 'Failed'}: ${result.name} ${result.message}`)
        .join('\n');
      setMessages((prev) => [
        ...prev.map((message) =>
          message.id === messageId ? { ...message, token: null } : message,
        ),
        {
          id: makeId(),
          role: 'assistant',
          text: results.every((result) => result.ok)
            ? `Done.\n${summary}`
            : `Some actions failed.\n${summary}`,
        },
      ]);
    } catch (err: any) {
      const message = err.message || 'Could not execute the action.';
      setError(message);
      setMessages((prev) => [
        ...prev.map((entry) => (entry.id === messageId ? { ...entry, token: null } : entry)),
        { id: makeId(), role: 'system', text: message },
      ]);
    } finally {
      setExecutingId(null);
    }
  }

  function cancelProposal(messageId: string) {
    setMessages((prev) =>
      prev.map((message) => (message.id === messageId ? { ...message, token: null } : message)),
    );
    setMessages((prev) => [
      ...prev,
      { id: makeId(), role: 'assistant', text: 'Cancelled. No device was changed.' },
    ]);
  }

  async function savePreview(messageId: string, preview: AutomationRule) {
    setExecutingId(messageId);
    setError(null);
    try {
      const saved = await haClient.saveAutomation({ ...preview, enabled: false });
      setMessages((prev) => [
        ...prev.map((message) =>
          message.id === messageId ? { ...message, saved: true, preview: saved } : message,
        ),
        {
          id: makeId(),
          role: 'assistant',
          text: `Saved "${saved.name}" as disabled. Open Automations to review and enable it.`,
        },
      ]);
    } catch (err: any) {
      const message = err.message || 'Could not save the automation.';
      setError(message);
      setMessages((prev) => [...prev, { id: makeId(), role: 'system', text: message }]);
    } finally {
      setExecutingId(null);
    }
  }

  function clearConversation() {
    setMessages([]);
    setError(null);
    setObservations([]);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }

  function toggleVoice() {
    setVoiceError(null);
    if (listening) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setListening(false);
      return;
    }

    const Recognition = getSpeechRecognition();
    if (!Recognition) {
      setVoiceError('Voice input is not supported in this browser. Use Chrome or Edge, or type your command.');
      return;
    }

    try {
      const recognition = new Recognition();
      recognition.lang = navigator.language || 'en-US';
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event: any) => {
        const transcript = Array.from(event.results || [])
          .map((result: any) => result?.[0]?.transcript || '')
          .join(' ')
          .trim();
        if (transcript) {
          setInput(transcript);
          setVoiceError(null);
        }
      };
      recognition.onerror = (event: any) => {
        const code = event?.error || 'unknown';
        if (code === 'not-allowed' || code === 'service-not-allowed') {
          setVoiceError('Microphone permission was denied. Allow microphone access in the browser and try again.');
        } else if (code === 'no-speech') {
          setVoiceError('No speech was recognized. Try again.');
        } else if (code === 'audio-capture') {
          setVoiceError('No microphone was found.');
        } else {
          setVoiceError(`Voice input error: ${code}.`);
        }
        setListening(false);
      };
      recognition.onend = () => setListening(false);
      recognitionRef.current = recognition;
      recognition.start();
      setListening(true);
    } catch {
      setVoiceError('Could not start voice input.');
      setListening(false);
    }
  }

  const configured = aiConfig?.configured !== false;

  const tabs: { key: Tab; label: string; icon: typeof Sparkles }[] = [
    { key: 'chat', label: 'Chat', icon: Sparkles },
    { key: 'insights', label: 'Insights', icon: Lightbulb },
    { key: 'energy', label: 'Energy', icon: Zap },
  ];

  const energyMaxPower = energy?.available
    ? Math.max(...energy.powerSensors.map((sensor) => sensor.watts), 1)
    : 1;
  const energyMaxDaily = energy?.available
    ? Math.max(...energy.dailySeries.map((day) => day.kwh), 0.001)
    : 1;

  return (
    <div className="space-y-6 sm:space-y-7">
      <PageIntro
        eyebrow="NEXA intelligence"
        title="AI Assistant"
        description="Ask about your home or control lights with natural language. Answers use live Home Assistant data."
        actions={
          <span className="inline-flex min-h-11 items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 text-xs text-white/60">
            <span className="h-1.5 w-1.5 rounded-full bg-nexa-gold shadow-[0_0_8px_rgba(212,175,55,0.8)]" aria-hidden="true" />
            Live Home Assistant data
          </span>
        }
      />

      <div
        role="tablist"
        aria-label="Assistant sections"
        className="grid w-full grid-cols-3 gap-1 rounded-full border border-white/10 bg-white/[0.04] p-1 sm:inline-flex sm:w-auto"
      >
        {tabs.map((item) => {
          const Icon = item.icon;
          const selected = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              role="tab"
              id={`assistant-tab-${item.key}`}
              aria-selected={selected}
              aria-controls={`assistant-panel-${item.key}`}
              onClick={() => setTab(item.key)}
              className={cn(
                'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-full px-4 text-xs font-semibold transition-all duration-300 sm:px-5',
                selected
                  ? 'bg-nexa-gold text-nexa-black shadow-gold-glow'
                  : 'text-white/55 hover:bg-white/[0.05] hover:text-white',
              )}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {item.label}
            </button>
          );
        })}
      </div>

      {tab === 'chat' && (
        <div
          role="tabpanel"
          id="assistant-panel-chat"
          aria-labelledby="assistant-tab-chat"
          className="space-y-3"
        >
          {aiConfig && !aiConfig.configured && (
            <Alert tone="dark">
              AI provider is not configured. Set AI_API_KEY (or BYTEPLUS_API_KEY) and AI_MODEL (or
              BYTEPLUS_MODEL) in backend/.env, then restart the backend.
            </Alert>
          )}

          <Card className="flex h-[calc(100dvh-21rem)] min-h-[480px] max-h-[780px] min-w-0 flex-col overflow-hidden p-0">
            <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-white/[0.05] px-3 py-3 sm:px-5">
              <button
                type="button"
                onClick={() => setAutoMode((value) => !value)}
                aria-pressed={autoMode}
                className={cn(
                  'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-colors',
                  autoMode
                    ? 'border-nexa-gold bg-nexa-gold text-nexa-black'
                    : 'border-white/10 bg-white/[0.05] text-white/65 hover:border-nexa-gold/50 hover:text-white',
                )}
                title="Describe an automation and get a preview"
              >
                <Zap className="h-3.5 w-3.5" aria-hidden="true" />
                {autoMode ? 'Automation mode: ON' : 'Create automation'}
              </button>
              <button
                type="button"
                onClick={() => setSpeakEnabled((value) => !value)}
                disabled={!speechOutputSupported}
                aria-pressed={speakEnabled}
                className={cn(
                  'inline-flex min-h-10 items-center gap-1.5 rounded-full border px-3.5 text-xs font-semibold transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                  speakEnabled
                    ? 'border-nexa-gold bg-nexa-gold text-nexa-black'
                    : 'border-white/10 bg-white/[0.05] text-white/65 hover:border-nexa-gold/50 hover:text-white',
                )}
                title="Read assistant replies aloud"
              >
                {speakEnabled ? (
                  <Volume2 className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <VolumeX className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span className="hidden sm:inline">
                  {speakEnabled ? 'Spoken replies: ON' : 'Spoken replies: OFF'}
                </span>
                <span className="sm:hidden">{speakEnabled ? 'Voice on' : 'Voice off'}</span>
              </button>
              <button
                type="button"
                onClick={clearConversation}
                disabled={messages.length === 0}
                className="ml-auto inline-flex min-h-10 items-center gap-1.5 rounded-full px-3 text-xs font-semibold text-white/55 transition-colors hover:bg-nexa-gold/10 hover:text-white disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Clear conversation</span>
                <span className="sm:hidden">Clear</span>
              </button>
            </div>

            {aiConfig?.configured && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-white/10 bg-white/[0.045] px-4 py-2 text-[11px] text-white/42 sm:px-5">
                <span className="font-medium text-white/55">Provider: {aiConfig.provider}</span>
                <span aria-hidden="true">·</span>
                <span>Model: {aiConfig.model}</span>
              </div>
            )}

            <div
              ref={messagesContainerRef}
              className="min-h-0 flex-1 space-y-4 overflow-y-auto bg-white/[0.035] px-3 py-4 sm:px-5 sm:py-5"
            >
              {messages.length === 0 && (
                <div className="flex min-h-full flex-col items-center justify-center px-2 py-6 text-center">
                  <span
                    className="flex h-14 w-14 items-center justify-center rounded-2xl border border-nexa-gold/35 bg-white/[0.05] text-gold-light shadow-premium"
                    aria-hidden="true"
                  >
                    <Bot className="h-6 w-6" strokeWidth={1.7} />
                  </span>
                  <h3 className="mt-4 font-display text-xl font-semibold tracking-[-0.03em] text-white">
                    Ask NEXA about your smart home
                  </h3>
                  <p className="mt-1.5 max-w-md text-xs leading-relaxed text-white/55 sm:text-sm">
                    Try one of these prompts, or describe what you want in your own words.
                  </p>
                  <div className="mt-5 flex flex-wrap justify-center gap-2">
                    {QUICK_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => void sendMessage(prompt)}
                        className="inline-flex min-h-10 items-center rounded-full border border-white/10 bg-white/[0.05] px-3.5 text-xs font-medium text-white/75 transition-colors hover:border-nexa-gold hover:bg-nexa-gold/10 hover:text-white"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {messages.map((message) => {
                const isUser = message.role === 'user';
                const isSystem = message.role === 'system';
                return (
                  <div key={message.id} className={cn('flex', isUser ? 'justify-end' : 'justify-start')}>
                    <div
                      className={cn(
                        'max-w-[92%] whitespace-pre-line break-words rounded-[1.35rem] px-4 py-3 text-sm leading-relaxed sm:max-w-[82%]',
                        isUser
                          ? 'rounded-br-md bg-nexa-gold text-nexa-black shadow-gold-glow'
                          : isSystem
                            ? 'rounded-bl-md border border-nexa-gold/45 bg-nexa-gold/10 text-white'
                            : 'rounded-bl-md border border-white/[0.08] bg-white/[0.05] text-white shadow-sm',
                      )}
                    >
                      {!isUser && !isSystem && (
                        <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/42">
                          <Bot className="h-3.5 w-3.5 text-gold-light" aria-hidden="true" />
                          NEXA
                        </div>
                      )}
                      {message.text}

                      {message.proposals && message.proposals.length > 0 && (
                        <div className="mt-3 rounded-xl border border-white/[0.08] bg-white/[0.05] p-3 text-white">
                          <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/42">
                            Confirmation required
                          </p>
                          <ul className="space-y-1.5">
                            {message.proposals.map((proposal, index) => (
                              <li key={`${proposal.entityId}-${index}`} className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-nexa-gold" aria-hidden="true" />
                                <span className="font-semibold">{proposal.entityName}</span>
                                <span className="text-white/55">{actionLabel(proposal)}</span>
                              </li>
                            ))}
                          </ul>
                          {message.token ? (
                            <div className="mt-3 flex flex-wrap gap-2">
                              <Button
                                size="sm"
                                onClick={() => void confirmProposal(message.id, message.token as string)}
                                disabled={executingId === message.id}
                                loading={executingId === message.id}
                              >
                                {executingId === message.id ? 'Executing…' : 'Confirm & execute'}
                              </Button>
                              <Button
                                variant="quiet"
                                size="sm"
                                onClick={() => cancelProposal(message.id)}
                                disabled={executingId === message.id}
                              >
                                Cancel
                              </Button>
                            </div>
                          ) : (
                            <p className="mt-2 text-[11px] text-white/42">
                              {executingId === message.id ? 'Executing…' : 'No longer pending.'}
                            </p>
                          )}
                        </div>
                      )}

                      {message.preview && (
                        <div className="mt-3 rounded-xl border border-white/[0.08] bg-white/[0.05] p-3 text-white">
                          <p className="mb-2 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/42">
                            Automation preview (not saved)
                          </p>
                          <p className="font-display text-sm font-semibold text-white">
                            {message.preview.name}
                          </p>
                          {message.preview.description && (
                            <p className="mt-0.5 text-xs text-white/55">{message.preview.description}</p>
                          )}
                          <dl className="mt-2.5 space-y-1.5 text-xs">
                            <div>
                              <dt className="inline font-semibold text-white/42">Trigger: </dt>
                              <dd className="inline text-white/85">{triggerText(message.preview)}</dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-white/42">Conditions: </dt>
                              <dd className="inline text-white/85">
                                {message.preview.conditions?.length
                                  ? message.preview.conditions
                                      .map((condition: any) =>
                                        condition.type === 'time_range'
                                          ? `time ${condition.start}-${condition.end}`
                                          : condition.type === 'day_of_week'
                                            ? `days ${(condition.days || []).join(',')}`
                                            : condition.type === 'sun'
                                              ? `sun ${condition.state}`
                                              : `${condition.type} ${condition.entityName || condition.entityId || ''} ${condition.state || ''}`
                                                  .trim(),
                                      )
                                      .join('; ')
                                  : 'None'}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-white/42">Actions: </dt>
                              <dd className="inline text-white/85">
                                {(message.preview.actions || [])
                                  .map((action: any) =>
                                    `${action.type.replace(/_/g, ' ')} ${action.entityName || action.entityId || ''}${
                                      action.brightness ? ` (${action.brightness}%)` : ''
                                    }`.trim(),
                                  )
                                  .join('; ') || 'None'}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-white/42">Cooldown: </dt>
                              <dd className="inline text-white/85">{message.preview.cooldownSeconds}s</dd>
                            </div>
                            <div>
                              <dt className="inline font-semibold text-white/42">State after save: </dt>
                              <dd className="inline text-white/85">Disabled (you must enable it in Automations)</dd>
                            </div>
                          </dl>
                          {message.warning && (
                            <p className="mt-2.5 rounded-lg border border-nexa-gold/40 bg-nexa-gold/10 px-2.5 py-2 text-xs leading-relaxed text-white/75">
                              {message.warning}
                            </p>
                          )}
                          <div className="mt-3 flex flex-wrap gap-2">
                            <Button
                              size="sm"
                              onClick={() => void savePreview(message.id, message.preview as AutomationRule)}
                              disabled={message.saved || executingId === message.id}
                              loading={executingId === message.id}
                            >
                              {message.saved
                                ? 'Saved'
                                : executingId === message.id
                                  ? 'Saving…'
                                  : 'Save as disabled'}
                            </Button>
                            <Link to="/automations" className={buttonStyles('quiet', 'sm')}>
                              Open Automations
                            </Link>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {sending && (
                <div className="flex justify-start">
                  <div className="flex items-center gap-1.5 rounded-[1.35rem] rounded-bl-md border border-white/[0.08] bg-white/[0.05] px-4 py-3 shadow-sm">
                    <span className="h-2 w-2 animate-bounce rounded-full bg-nexa-gold" />
                    <span
                      className="h-2 w-2 animate-bounce rounded-full bg-nexa-gold"
                      style={{ animationDelay: '0.15s' }}
                    />
                    <span
                      className="h-2 w-2 animate-bounce rounded-full bg-nexa-gold"
                      style={{ animationDelay: '0.3s' }}
                    />
                    <span className="ml-1.5 text-xs text-white/55">
                      {autoMode ? 'Generating automation…' : 'Thinking…'}
                    </span>
                  </div>
                </div>
              )}
            </div>

            {(error || voiceError) && (
              <div className="space-y-2 border-t border-white/10 bg-white/[0.05] px-3 pb-1 pt-3 sm:px-5">
                {error && (
                  <Alert role="alert">
                    {error}
                  </Alert>
                )}
                {voiceError && <Alert>{voiceError}</Alert>}
              </div>
            )}

            <div className="border-t border-white/10 bg-white/[0.05] p-3 sm:p-4">
              {autoMode && (
                <p className="mb-2 rounded-xl border border-nexa-gold/30 bg-nexa-gold/10 px-3 py-2 text-[11px] leading-relaxed text-white/75">
                  Automation mode: describe a rule, for example "When motion is detected in the bedroom
                  after sunset, turn on the bedroom light."
                </p>
              )}
              {listening && (
                <p className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-white/75">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-nexa-gold" aria-hidden="true" />
                  Listening… speak your command, then check the text before sending.
                </p>
              )}
              <div className="flex items-end gap-2">
                <button
                  type="button"
                  onClick={toggleVoice}
                  className={cn(
                    'flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border transition-colors disabled:cursor-not-allowed disabled:opacity-40',
                    listening
                      ? 'border-nexa-gold bg-nexa-gold text-nexa-black'
                      : 'border-white/10 bg-white/[0.05] text-white/65 hover:border-nexa-gold/50 hover:text-white',
                  )}
                  title={
                    speechSupported
                      ? listening
                        ? 'Stop voice input'
                        : 'Start voice input'
                      : 'Voice input not supported in this browser'
                  }
                  aria-label={listening ? 'Stop voice input' : 'Start voice input'}
                >
                  {listening ? (
                    <Square className="h-4 w-4" aria-hidden="true" />
                  ) : (
                    <Mic className="h-4 w-4" aria-hidden="true" />
                  )}
                </button>
                <label htmlFor="assistant-input" className="sr-only">
                  Message NEXA
                </label>
                <textarea
                  id="assistant-input"
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      void sendMessage();
                    }
                  }}
                  rows={1}
                  placeholder={
                    autoMode
                      ? 'Describe the automation…'
                      : listening
                        ? 'Recognized text — edit, then send'
                        : 'Message NEXA…'
                  }
                  className="input max-h-32 min-h-[2.9rem] min-w-0 flex-1 resize-none py-2.5"
                />
                <Button
                  onClick={() => void sendMessage()}
                  disabled={sending || !input.trim()}
                  size="icon"
                  aria-label={sending ? 'Sending message' : 'Send message'}
                  title="Send message"
                >
                  {sending ? (
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  ) : (
                    <Send className="h-4 w-4" aria-hidden="true" />
                  )}
                </Button>
              </div>
            </div>
          </Card>
        </div>
      )}

      {tab === 'insights' && (
        <div
          role="tabpanel"
          id="assistant-panel-insights"
          aria-labelledby="assistant-tab-insights"
          className="space-y-5"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <h3 className="font-display text-xl font-semibold tracking-[-0.03em] text-white sm:text-2xl">
                Smart home insights
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-white/45">
                Last 7 days · Calculated from stored NEXA activity and Home Assistant states
              </p>
            </div>
            <Button
              variant="darkOutline"
              size="sm"
              onClick={() => void loadInsights()}
              disabled={insightsLoading}
              className="w-full sm:w-auto"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', insightsLoading && 'animate-spin')}
                aria-hidden="true"
              />
              {insightsLoading ? 'Loading…' : 'Refresh'}
            </Button>
          </div>

          {insightsError && (
            <Alert tone="dark" role="alert">
              {insightsError}
            </Alert>
          )}

          {insightsLoading && !insights ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
              {[0, 1, 2, 3, 4, 5].map((item) => (
                <div key={item} className="surface-dark space-y-3 p-5">
                  <Skeleton tone="dark" className="h-4 w-1/2" />
                  <Skeleton tone="dark" className="h-16 w-full" />
                </div>
              ))}
            </div>
          ) : insights ? (
            <>
              {!haAvailable && (
                <Alert tone="dark">
                  Home Assistant is not reachable. Device availability is missing; activity statistics
                  are still shown.
                </Alert>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                <InsightCard title="Daily summary">
                  <div className="grid grid-cols-2 gap-3">
                    {[
                      ['Motion events', insights.dailySummary.motionEvents],
                      ['Light changes', insights.dailySummary.lightChanges],
                      ['Automation actions', insights.dailySummary.automationActions],
                      ['Unavailable events', insights.dailySummary.unavailableEvents],
                    ].map(([label, value]) => (
                      <div key={label} className="rounded-xl border border-white/[0.07] bg-white/[0.045] p-3">
                        <p className="text-[10px] font-semibold uppercase leading-tight tracking-[0.1em] text-white/42">
                          {label}
                        </p>
                        <p className="mt-1.5 font-display text-xl font-semibold leading-none tabular-nums tracking-[-0.03em] text-white">
                          {value}
                        </p>
                      </div>
                    ))}
                  </div>
                  <p className="mt-3 text-[11px] leading-relaxed text-white/42">
                    {insights.activitiesAnalyzed} activity records analyzed in {insights.periodDays} days
                  </p>
                </InsightCard>

                <InsightCard title="Most frequently used lights">
                  {insights.topLights.length === 0 ? (
                    <EmptyInsight>No light activity recorded yet.</EmptyInsight>
                  ) : (
                    <ul className="space-y-2">
                      {insights.topLights.map((light) => (
                        <li key={light.entityId} className="flex items-center justify-between gap-3 text-sm">
                          <span className="min-w-0 truncate text-white/75">{light.entityName}</span>
                          <span className="shrink-0 font-semibold tabular-nums text-white">
                            {light.count}×
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </InsightCard>

                <InsightCard title="Most active motion sensors">
                  {insights.topMotionSensors.length === 0 ? (
                    <EmptyInsight>No motion activity recorded yet.</EmptyInsight>
                  ) : (
                    <ul className="space-y-2">
                      {insights.topMotionSensors.map((sensor) => (
                        <li key={sensor.entityId} className="flex items-center justify-between gap-3 text-sm">
                          <span className="min-w-0 truncate text-white/75">{sensor.entityName}</span>
                          <span className="shrink-0 font-semibold tabular-nums text-white">
                            {sensor.count}×
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </InsightCard>

                <InsightCard title="Device availability problems">
                  {insights.unavailableDevices.length === 0 ? (
                    <EmptyInsight>
                      {haAvailable
                        ? 'No devices are unavailable right now.'
                        : 'Unavailable list needs Home Assistant.'}
                    </EmptyInsight>
                  ) : (
                    <ul className="space-y-2">
                      {insights.unavailableDevices.map((device) => (
                        <li key={device.entityId} className="flex items-center justify-between gap-3 text-sm">
                          <span className="min-w-0 truncate text-white/75">{device.entityName}</span>
                          <span className="shrink-0 text-xs font-medium text-gold-light">
                            {device.count} drop events
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </InsightCard>

                <InsightCard title="Frequently triggered automations">
                  {insights.frequentlyTriggeredAutomations.length === 0 ? (
                    <EmptyInsight>No automation runs recorded yet.</EmptyInsight>
                  ) : (
                    <ul className="space-y-2">
                      {insights.frequentlyTriggeredAutomations.map((rule) => (
                        <li key={rule.automationId} className="flex items-start justify-between gap-3 text-sm">
                          <span className="min-w-0 break-words text-white/75">{rule.automationName}</span>
                          <span className="shrink-0 text-right text-[11px] leading-relaxed text-white/55">
                            {rule.executed} runs{rule.failed ? ` · ${rule.failed} failed` : ''}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </InsightCard>

                <InsightCard title="Unusual activity patterns">
                  {insights.unusualActivity.length === 0 ? (
                    <EmptyInsight>No unusual activity detected against the 7-day average.</EmptyInsight>
                  ) : (
                    <ul className="space-y-2.5">
                      {insights.unusualActivity.map((item, index) => (
                        <li key={index} className="text-sm leading-relaxed text-white/75">
                          {item.message}
                          <span className="mt-0.5 block text-[11px] text-white/42">
                            {item.events} events vs {item.averagePerHour} average per hour
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </InsightCard>
              </div>

              <Card className="p-5 sm:p-6">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                  <div className="flex min-w-0 items-start gap-3">
                    <span
                      className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-nexa-gold/30 bg-nexa-gold/10 text-gold-light"
                      aria-hidden="true"
                    >
                      <Sparkles className="h-5 w-5" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="font-display text-base font-semibold text-white sm:text-lg">
                          AI observations
                        </h4>
                        <Badge tone="dark">AI-generated</Badge>
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-white/55">
                        Written by the AI from the measured data above. These are observations, not
                        measurements.
                      </p>
                    </div>
                  </div>
                  <Button
                    variant="dark"
                    size="sm"
                    onClick={() => void generateObservations()}
                    disabled={observationsLoading || !configured}
                    loading={observationsLoading}
                    className="w-full shrink-0 sm:w-auto"
                  >
                    {!observationsLoading && <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />}
                    {observationsLoading
                      ? 'Analyzing…'
                      : observations.length
                        ? 'Regenerate'
                        : 'Generate observations'}
                  </Button>
                </div>

                {observationsError && (
                  <Alert role="alert" className="mt-4">
                    {observationsError}
                  </Alert>
                )}
                {!configured && (
                  <Alert className="mt-4">
                    AI provider is not configured, so observations are unavailable.
                  </Alert>
                )}
                {observations.length > 0 && (
                  <ul className="mt-4 space-y-2.5 rounded-2xl border border-white/[0.07] bg-white/[0.045] p-4">
                    {observations.map((line, index) => (
                      <li key={index} className="flex items-start gap-2.5 text-sm leading-relaxed text-white/85">
                        <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-nexa-gold" aria-hidden="true" />
                        <span className="min-w-0 break-words">{line}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Card>

              <section aria-label="Intelligent suggestions">
                <div className="mb-3 flex flex-wrap items-center gap-2">
                  <h3 className="font-display text-xl font-semibold tracking-[-0.03em] text-white sm:text-2xl">
                    Intelligent suggestions
                  </h3>
                  <Badge tone="outline">Based on measured data</Badge>
                </div>
                <p className="mb-4 max-w-2xl text-xs leading-relaxed text-white/45">
                  Suggestions are not applied automatically. Nothing in your home or automations
                  changes unless you do it.
                </p>
                {suggestions.length === 0 ? (
                  <Card className="p-5">
                    <EmptyState
                      icon={<Lightbulb className="h-5 w-5" aria-hidden="true" />}
                      title="Not enough activity data yet"
                      description="Suggestions appear after some device usage."
                      className="py-6"
                    />
                  </Card>
                ) : (
                  <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                    {suggestions.map((suggestion) => (
                      <Card key={suggestion.id} className="flex flex-col p-5">
                        <h4 className="font-display text-base font-semibold leading-snug text-white">
                          {suggestion.title}
                        </h4>
                        <p className="mt-2 text-sm leading-relaxed text-white/65">{suggestion.explanation}</p>
                        <p className="mt-2 break-words text-[11px] leading-relaxed text-white/42">
                          Supporting data: {suggestion.supportingData}
                        </p>
                        <div className="surface-gold mt-3 p-3 text-xs leading-relaxed text-white/85">
                          <span className="font-semibold text-white">Suggested action: </span>
                          {suggestion.suggestedAction}
                        </div>
                        <Link
                          to="/automations"
                          className="mt-4 inline-flex min-h-10 items-center gap-1.5 text-xs font-semibold text-white/75 underline decoration-nexa-gold decoration-2 underline-offset-4 transition-colors hover:text-white"
                        >
                          Go to Automations
                          <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                        </Link>
                      </Card>
                    ))}
                  </div>
                )}
              </section>
            </>
          ) : null}
        </div>
      )}

      {tab === 'energy' && (
        <div
          role="tabpanel"
          id="assistant-panel-energy"
          aria-labelledby="assistant-tab-energy"
          className="space-y-5"
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="min-w-0">
              <h3 className="font-display text-xl font-semibold tracking-[-0.03em] text-white sm:text-2xl">
                Energy monitoring
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-white/45">
                Read from Home Assistant power and energy sensors
              </p>
            </div>
            <Button
              variant="darkOutline"
              size="sm"
              onClick={() => void loadEnergy()}
              disabled={energyLoading}
              className="w-full sm:w-auto"
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', energyLoading && 'animate-spin')}
                aria-hidden="true"
              />
              {energyLoading ? 'Loading…' : 'Refresh'}
            </Button>
          </div>

          {energyError && (
            <Alert tone="dark" role="alert">
              {energyError}
            </Alert>
          )}

          {energyLoading && !energy ? (
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              {[0, 1, 2].map((item) => (
                <div key={item} className="surface-dark space-y-3 p-5">
                  <Skeleton tone="dark" className="h-3 w-24" />
                  <Skeleton tone="dark" className="h-8 w-32" />
                </div>
              ))}
            </div>
          ) : energy ? (
            !energy.available ? (
              <Card className="p-5 sm:p-6">
                <div className="flex flex-wrap items-center gap-2">
                  <h4 className="font-display text-base font-semibold text-white sm:text-lg">
                    Energy monitoring unavailable
                  </h4>
                  <Badge tone="neutral">No sensors</Badge>
                </div>
                <p className="mt-2 text-sm leading-relaxed text-white/65">{energy.message}</p>
              </Card>
            ) : (
              <>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 sm:gap-4">
                  <Card className="p-5">
                    <p className="text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/55">
                      Current power usage
                    </p>
                    <p className="mt-3 break-words font-display text-2xl font-semibold leading-none tracking-[-0.04em] text-white sm:text-[1.75rem]">
                      {energy.currentPowerW !== null ? `${energy.currentPowerW} W` : 'Not available'}
                    </p>
                    <p className="mt-2 text-[11px] text-white/42">Live from power sensors</p>
                  </Card>
                  <Card className="border-nexa-gold/35 bg-gradient-to-br from-nexa-gold/15 to-[#101010] p-5">
                    <p className="text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/55">
                      Today (measured)
                    </p>
                    <p className="mt-3 break-words font-display text-2xl font-semibold leading-none tracking-[-0.04em] text-white sm:text-[1.75rem]">
                      {energy.todayKwh !== null ? `${energy.todayKwh} kWh` : 'Not enough samples'}
                    </p>
                    <p className="mt-2 text-[11px] text-white/42">From NEXA recorded samples</p>
                  </Card>
                  <Card className="p-5">
                    <p className="text-[10px] font-semibold uppercase leading-tight tracking-[0.12em] text-white/55">
                      This month (measured)
                    </p>
                    <p className="mt-3 break-words font-display text-2xl font-semibold leading-none tracking-[-0.04em] text-white sm:text-[1.75rem]">
                      {energy.monthKwh !== null ? `${energy.monthKwh} kWh` : 'Not enough samples'}
                    </p>
                    <p className="mt-2 text-[11px] text-white/42">From NEXA recorded samples</p>
                  </Card>
                </div>

                <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                  <Card className="min-w-0 p-5 sm:p-6">
                    <h4 className="font-display text-base font-semibold text-white sm:text-lg">
                      Device-wise power usage
                    </h4>
                    <div className="mt-4">
                      {energy.powerSensors.length === 0 ? (
                        <EmptyInsight>No power sensors found. Only energy meters are present.</EmptyInsight>
                      ) : (
                        <ul className="space-y-3.5">
                          {energy.powerSensors.map((sensor) => (
                            <li key={sensor.entityId} className="min-w-0">
                              <div className="flex items-baseline justify-between gap-3 text-sm">
                                <span className="min-w-0 truncate text-white/75">
                                  {sensor.name}
                                  {sensor.room ? <span className="text-white/42"> · {sensor.room}</span> : null}
                                </span>
                                <span className="shrink-0 font-semibold tabular-nums text-white">
                                  {sensor.watts} W
                                </span>
                              </div>
                              <div
                                className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-white/[0.07]"
                                role="meter"
                                aria-label={`${sensor.name} power usage`}
                                aria-valuemin={0}
                                aria-valuemax={energyMaxPower}
                                aria-valuenow={sensor.watts}
                              >
                                <div
                                  className="h-full rounded-full bg-gradient-to-r from-gold-600 to-nexa-gold transition-[width] duration-500"
                                  style={{
                                    width: `${Math.max(3, Math.min(100, (sensor.watts / energyMaxPower) * 100))}%`,
                                  }}
                                />
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </Card>

                  <Card className="min-w-0 p-5 sm:p-6">
                    <h4 className="font-display text-base font-semibold text-white sm:text-lg">
                      Daily energy usage
                    </h4>
                    <p className="mt-0.5 text-[11px] text-white/42">Measured samples, in kWh</p>
                    <div className="mt-4">
                      {energy.dailySeries.length === 0 ? (
                        <EmptyInsight>
                          No daily energy data yet. Keep the backend running to collect samples.
                        </EmptyInsight>
                      ) : (
                        <div className="rounded-2xl border border-white/[0.07] bg-white/[0.045] p-3 sm:p-4">
                          <div
                            className="flex h-48 items-end gap-2 overflow-x-auto pb-1"
                            role="img"
                            aria-label="Daily energy usage bar chart"
                          >
                            {energy.dailySeries.map((day) => {
                              const height = Math.max(6, Math.round((day.kwh / energyMaxDaily) * 128));
                              return (
                                <div
                                  key={day.date}
                                  className="flex min-w-[1.9rem] flex-1 flex-col items-center justify-end gap-1.5"
                                >
                                  <span className="text-[10px] font-medium tabular-nums text-white/65">
                                    {day.kwh}
                                  </span>
                                  <div
                                    className="w-full max-w-[2rem] rounded-t-lg bg-gradient-to-t from-gold-600 via-nexa-gold to-gold-200"
                                    style={{ height }}
                                    title={`${day.date}: ${day.kwh} kWh`}
                                  />
                                  <span className="text-[10px] tabular-nums text-white/42">
                                    {day.date.slice(5)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                    {energy.note && (
                      <p className="mt-3 break-words text-[11px] leading-relaxed text-white/42">
                        {energy.note}
                      </p>
                    )}
                  </Card>
                </div>

                {energy.energySensors.length > 0 && (
                  <Card className="min-w-0 p-5 sm:p-6">
                    <h4 className="font-display text-base font-semibold text-white sm:text-lg">
                      Energy meters
                    </h4>
                    <p className="mt-0.5 text-[11px] text-white/42">Current totals reported by Home Assistant</p>
                    <ul className="mt-4 divide-y divide-white/10">
                      {energy.energySensors.map((sensor) => (
                        <li key={sensor.entityId} className="flex items-center justify-between gap-3 py-2.5">
                          <span className="min-w-0 truncate text-sm text-white/75">{sensor.name}</span>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-white">
                            {sensor.totalKwh} {sensor.unit}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </Card>
                )}
              </>
            )
          ) : null}
        </div>
      )}
    </div>
  );
};
