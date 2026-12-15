import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  haClient,
  type AiConfig,
  type AiInsights,
  type AiProposalAction,
  type AiSuggestion,
  type AutomationRule,
  type EnergySummary,
} from '../services/homeAssistantService';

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

function cardClass(extra = ''): string {
  return `rounded-xl bg-white/80 backdrop-blur-sm border border-gray-100 p-4 ${extra}`;
}

export const Assistant: React.FC = () => {
  const [tab, setTab] = useState<Tab>('chat');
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
  const bottomRef = useRef<HTMLDivElement | null>(null);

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
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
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

  return (
    <div className="min-h-screen bg-gray-50">
      <main className="pt-24 pb-8">
        <div className="max-w-7xl mx-auto px-4 sm:px-6">
          <div className="bg-white/80 backdrop-blur-sm rounded-2xl p-5 sm:p-6 mb-6 border border-gray-100">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="text-2xl font-bold text-gray-900">AI Assistant</h2>
                <p className="text-gray-500 text-sm">
                  Ask about your home or control lights with natural language. Answers use live Home Assistant data.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {(['chat', 'insights', 'energy'] as Tab[]).map((key) => (
                  <button
                    key={key}
                    onClick={() => setTab(key)}
                    className={`px-3 py-1.5 rounded-full text-sm font-medium transition-colors ${
                      tab === key ? 'bg-indigo-600 text-white' : 'bg-gray-200 text-gray-600 hover:bg-gray-300'
                    }`}
                  >
                    {key === 'chat' ? 'Chat' : key === 'insights' ? 'Insights & Suggestions' : 'Energy'}
                  </button>
                ))}
              </div>
            </div>
            {tab === 'chat' && aiConfig && !aiConfig.configured && (
              <div className="mt-4 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                AI provider is not configured. Set AI_API_KEY (or BYTEPLUS_API_KEY) and AI_MODEL (or BYTEPLUS_MODEL) in
                backend/.env, then restart the backend.
              </div>
            )}
            {tab === 'chat' && aiConfig?.configured && (
              <p className="mt-3 text-xs text-gray-400">
                Provider: {aiConfig.provider} · Model: {aiConfig.model}
              </p>
            )}
          </div>

          {tab === 'chat' && (
            <div className="bg-white/80 backdrop-blur-sm rounded-2xl border border-gray-100 flex flex-col h-[calc(100vh-14rem)] min-h-[480px]">
              <div className="flex flex-wrap items-center gap-2 px-4 sm:px-5 py-3 border-b border-gray-100">
                <button
                  onClick={() => setAutoMode((value) => !value)}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors ${
                    autoMode ? 'bg-purple-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                  title="Describe an automation and get a preview"
                >
                  {autoMode ? 'Automation mode: ON' : 'Create automation'}
                </button>
                <button
                  onClick={() => setSpeakEnabled((value) => !value)}
                  disabled={!speechOutputSupported}
                  className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors disabled:opacity-40 ${
                    speakEnabled ? 'bg-indigo-600 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                  }`}
                  title="Read assistant replies aloud"
                >
                  {speakEnabled ? 'Spoken replies: ON' : 'Spoken replies: OFF'}
                </button>
                <div className="flex-1" />
                <button
                  onClick={clearConversation}
                  disabled={messages.length === 0}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium text-red-600 bg-red-50 hover:bg-red-100 disabled:opacity-40"
                >
                  Clear conversation
                </button>
              </div>

              <div className="flex-1 overflow-y-auto px-4 sm:px-5 py-4 space-y-3">
                {messages.length === 0 && (
                  <div className="text-center py-8">
                    <p className="text-gray-600 font-medium">Ask NEXA about your smart home</p>
                    <p className="text-sm text-gray-400 mt-1">Try one of these:</p>
                    <div className="flex flex-wrap justify-center gap-2 mt-4">
                      {QUICK_PROMPTS.map((prompt) => (
                        <button
                          key={prompt}
                          onClick={() => void sendMessage(prompt)}
                          className="px-3 py-1.5 rounded-full text-sm bg-white border border-gray-200 text-gray-600 hover:border-indigo-400 hover:text-indigo-600 transition-colors"
                        >
                          {prompt}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {messages.map((message) => (
                  <div
                    key={message.id}
                    className={`flex ${message.role === 'user' ? 'justify-end' : 'justify-start'}`}
                  >
                    <div
                      className={`max-w-[90%] sm:max-w-[80%] rounded-2xl px-4 py-2.5 text-sm whitespace-pre-line break-words ${
                        message.role === 'user'
                          ? 'bg-indigo-600 text-white rounded-br-md'
                          : message.role === 'system'
                            ? 'bg-red-50 text-red-700 border border-red-200'
                            : 'bg-gray-100 text-gray-900 rounded-bl-md'
                      }`}
                    >
                      {message.text}

                      {message.proposals && message.proposals.length > 0 && (
                        <div className="mt-3 rounded-xl bg-white border border-gray-200 p-3 text-gray-800">
                          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
                            Confirmation required
                          </p>
                          <ul className="space-y-1">
                            {message.proposals.map((proposal, index) => (
                              <li key={`${proposal.entityId}-${index}`} className="flex items-center gap-2">
                                <span className="w-2 h-2 rounded-full bg-amber-500" />
                                <span className="font-medium">{proposal.entityName}</span>
                                <span className="text-gray-500">{actionLabel(proposal)}</span>
                              </li>
                            ))}
                          </ul>
                          {message.token ? (
                            <div className="flex gap-2 mt-3">
                              <button
                                onClick={() => void confirmProposal(message.id, message.token as string)}
                                disabled={executingId === message.id}
                                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                              >
                                {executingId === message.id ? 'Executing...' : 'Confirm & execute'}
                              </button>
                              <button
                                onClick={() => cancelProposal(message.id)}
                                disabled={executingId === message.id}
                                className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200 disabled:opacity-50"
                              >
                                Cancel
                              </button>
                            </div>
                          ) : (
                            <p className="text-xs text-gray-400 mt-2">
                              {executingId === message.id ? 'Executing...' : 'No longer pending.'}
                            </p>
                          )}
                        </div>
                      )}

                      {message.preview && (
                        <div className="mt-3 rounded-xl bg-white border border-gray-200 p-3 text-gray-800">
                          <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide mb-2">
                            Automation preview (not saved)
                          </p>
                          <p className="font-semibold text-gray-900">{message.preview.name}</p>
                          {message.preview.description && (
                            <p className="text-xs text-gray-500 mt-0.5">{message.preview.description}</p>
                          )}
                          <dl className="mt-2 space-y-1 text-xs">
                            <div>
                              <dt className="inline text-gray-500">Trigger: </dt>
                              <dd className="inline">{triggerText(message.preview)}</dd>
                            </div>
                            <div>
                              <dt className="inline text-gray-500">Conditions: </dt>
                              <dd className="inline">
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
                                              .trim()
                                          )
                                      .join('; ')
                                  : 'None'}
                              </dd>
                            </div>
                            <div>
                              <dt className="inline text-gray-500">Actions: </dt>
                              <dd className="inline">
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
                              <dt className="inline text-gray-500">Cooldown: </dt>
                              <dd className="inline">{message.preview.cooldownSeconds}s</dd>
                            </div>
                            <div>
                              <dt className="inline text-gray-500">State after save: </dt>
                              <dd className="inline">Disabled (you must enable it in Automations)</dd>
                            </div>
                          </dl>
                          {message.warning && (
                            <p className="mt-2 text-xs text-amber-700 bg-amber-50 rounded-lg px-2 py-1.5">
                              {message.warning}
                            </p>
                          )}
                          <div className="flex gap-2 mt-3">
                            <button
                              onClick={() => void savePreview(message.id, message.preview as AutomationRule)}
                              disabled={message.saved || executingId === message.id}
                              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                            >
                              {message.saved ? 'Saved' : executingId === message.id ? 'Saving...' : 'Save as disabled'}
                            </button>
                            <Link
                              to="/automations"
                              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 text-gray-700 hover:bg-gray-200"
                            >
                              Open Automations
                            </Link>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                ))}

                {sending && (
                  <div className="flex justify-start">
                    <div className="bg-gray-100 rounded-2xl rounded-bl-md px-4 py-3 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" />
                      <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" style={{ animationDelay: '0.15s' }} />
                      <span className="w-2 h-2 rounded-full bg-gray-400 animate-bounce" style={{ animationDelay: '0.3s' }} />
                      <span className="text-xs text-gray-500 ml-1">
                        {autoMode ? 'Generating automation...' : 'Thinking...'}
                      </span>
                    </div>
                  </div>
                )}
                <div ref={bottomRef} />
              </div>

              {(error || voiceError) && (
                <div className="px-4 sm:px-5 pb-1">
                  {error && (
                    <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 mb-2">
                      {error}
                    </div>
                  )}
                  {voiceError && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                      {voiceError}
                    </div>
                  )}
                </div>
              )}

              <div className="border-t border-gray-100 p-3 sm:p-4">
                {autoMode && (
                  <p className="text-xs text-purple-600 mb-2">
                    Automation mode: describe a rule, for example "When motion is detected in the bedroom after sunset, turn on the bedroom light."
                  </p>
                )}
                {listening && (
                  <p className="text-xs text-indigo-600 mb-2">Listening... speak your command, then check the text before sending.</p>
                )}
                <div className="flex items-end gap-2">
                  <button
                    onClick={toggleVoice}
                    className={`shrink-0 w-10 h-10 rounded-xl flex items-center justify-center transition-colors ${
                      listening ? 'bg-red-500 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                    } disabled:opacity-40`}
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
                      <span className="w-3 h-3 rounded-sm bg-white" />
                    ) : (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth={2}
                          d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v4m-4 0h8"
                        />
                      </svg>
                    )}
                  </button>
                  <textarea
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
                        ? 'Describe the automation you want...'
                        : listening
                          ? 'Recognized text appears here. Edit it, then send.'
                          : 'Ask NEXA about your home...'
                    }
                    className="flex-1 resize-none px-3 py-2.5 bg-white border border-gray-200 rounded-xl text-sm focus:ring-2 focus:ring-indigo-500 focus:border-transparent max-h-32"
                  />
                  <button
                    onClick={() => void sendMessage()}
                    disabled={sending || !input.trim()}
                    className="shrink-0 px-4 h-10 rounded-xl bg-indigo-600 text-white text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
                  >
                    {sending ? '...' : 'Send'}
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'insights' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900">Smart Home Insights</h3>
                  <p className="text-xs text-gray-500">Last 7 days · Calculated from stored NEXA activity and Home Assistant states</p>
                </div>
                <button
                  onClick={() => void loadInsights()}
                  disabled={insightsLoading}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 hover:bg-gray-200 disabled:opacity-50"
                >
                  {insightsLoading ? 'Loading...' : 'Refresh'}
                </button>
              </div>

              {insightsError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{insightsError}</div>
              )}

              {insightsLoading && !insights ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 animate-pulse">
                  <div className="h-40 bg-gray-100 rounded-xl" />
                  <div className="h-40 bg-gray-100 rounded-xl" />
                  <div className="h-40 bg-gray-100 rounded-xl" />
                  <div className="h-40 bg-gray-100 rounded-xl" />
                </div>
              ) : insights ? (
                <>
                  {!haAvailable && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
                      Home Assistant is not reachable. Device availability is missing; activity statistics are still shown.
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Daily summary</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      <div className="grid grid-cols-2 gap-2 text-sm">
                        <div><p className="text-gray-500 text-xs">Motion events</p><p className="font-semibold">{insights.dailySummary.motionEvents}</p></div>
                        <div><p className="text-gray-500 text-xs">Light changes</p><p className="font-semibold">{insights.dailySummary.lightChanges}</p></div>
                        <div><p className="text-gray-500 text-xs">Automation actions</p><p className="font-semibold">{insights.dailySummary.automationActions}</p></div>
                        <div><p className="text-gray-500 text-xs">Unavailable events</p><p className="font-semibold">{insights.dailySummary.unavailableEvents}</p></div>
                      </div>
                      <p className="text-xs text-gray-400 mt-3">{insights.activitiesAnalyzed} activity records analyzed in {insights.periodDays} days</p>
                    </div>

                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Most frequently used lights</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      {insights.topLights.length === 0 ? (
                        <p className="text-sm text-gray-400">No light activity recorded yet.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm">
                          {insights.topLights.map((light) => (
                            <li key={light.entityId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">{light.entityName}</span>
                              <span className="font-semibold text-gray-900">{light.count}×</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Most active motion sensors</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      {insights.topMotionSensors.length === 0 ? (
                        <p className="text-sm text-gray-400">No motion activity recorded yet.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm">
                          {insights.topMotionSensors.map((sensor) => (
                            <li key={sensor.entityId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">{sensor.entityName}</span>
                              <span className="font-semibold text-gray-900">{sensor.count}×</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Device availability problems</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      {insights.unavailableDevices.length === 0 ? (
                        <p className="text-sm text-gray-400">
                          {haAvailable ? 'No devices are unavailable right now.' : 'Unavailable list needs Home Assistant.'}
                        </p>
                      ) : (
                        <ul className="space-y-1.5 text-sm">
                          {insights.unavailableDevices.map((device) => (
                            <li key={device.entityId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">{device.entityName}</span>
                              <span className="text-xs text-orange-600">{device.count} drop events</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Frequently triggered automations</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      {insights.frequentlyTriggeredAutomations.length === 0 ? (
                        <p className="text-sm text-gray-400">No automation runs recorded yet.</p>
                      ) : (
                        <ul className="space-y-1.5 text-sm">
                          {insights.frequentlyTriggeredAutomations.map((rule) => (
                            <li key={rule.automationId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">{rule.automationName}</span>
                              <span className="text-xs text-gray-500">
                                {rule.executed} runs{rule.failed ? ` · ${rule.failed} failed` : ''}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={cardClass()}>
                      <div className="flex items-center justify-between mb-3">
                        <h4 className="font-semibold text-gray-900">Unusual activity patterns</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Measured</span>
                      </div>
                      {insights.unusualActivity.length === 0 ? (
                        <p className="text-sm text-gray-400">No unusual activity detected against the 7-day average.</p>
                      ) : (
                        <ul className="space-y-2 text-sm">
                          {insights.unusualActivity.map((item, index) => (
                            <li key={index} className="text-gray-700">
                              {item.message}
                              <span className="block text-xs text-gray-400">
                                {item.events} events vs {item.averagePerHour} average per hour
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>

                  <div className={cardClass('border-purple-100')}>
                    <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
                      <div className="flex items-center gap-2">
                        <h4 className="font-semibold text-gray-900">AI observations</h4>
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-purple-100 text-purple-700">AI-generated</span>
                      </div>
                      <button
                        onClick={() => void generateObservations()}
                        disabled={observationsLoading || !configured}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50"
                      >
                        {observationsLoading ? 'Analyzing...' : observations.length ? 'Regenerate' : 'Generate observations'}
                      </button>
                    </div>
                    <p className="text-xs text-gray-500 mb-3">
                      Written by the AI from the measured data above. These are observations, not measurements.
                    </p>
                    {observationsError && (
                      <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 mb-2">{observationsError}</div>
                    )}
                    {!configured && (
                      <p className="text-xs text-amber-700">AI provider is not configured, so observations are unavailable.</p>
                    )}
                    {observations.length > 0 && (
                      <ul className="space-y-1.5 text-sm text-gray-700 list-disc pl-5">
                        {observations.map((line, index) => (
                          <li key={index}>{line}</li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center gap-2 mb-3">
                      <h3 className="text-lg font-semibold text-gray-900">Intelligent suggestions</h3>
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-green-100 text-green-700">Based on measured data</span>
                    </div>
                    <p className="text-xs text-gray-500 mb-3">
                      Suggestions are not applied automatically. Nothing in your home or automations changes unless you do it.
                    </p>
                    {suggestions.length === 0 ? (
                      <div className={cardClass()}>
                        <p className="text-sm text-gray-400">Not enough activity data yet. Suggestions appear after some device usage.</p>
                      </div>
                    ) : (
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {suggestions.map((suggestion) => (
                          <div key={suggestion.id} className={cardClass()}>
                            <h4 className="font-semibold text-gray-900">{suggestion.title}</h4>
                            <p className="text-sm text-gray-600 mt-1">{suggestion.explanation}</p>
                            <p className="text-xs text-gray-400 mt-2">Supporting data: {suggestion.supportingData}</p>
                            <div className="mt-3 rounded-lg bg-indigo-50 px-3 py-2 text-xs text-indigo-800">
                              <span className="font-semibold">Suggested action: </span>
                              {suggestion.suggestedAction}
                            </div>
                            <Link
                              to="/automations"
                              className="inline-block mt-3 text-xs font-medium text-indigo-600 hover:text-indigo-800"
                            >
                              Go to Automations →
                            </Link>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          )}

          {tab === 'energy' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-lg font-semibold text-gray-900">Energy Monitoring</h3>
                  <p className="text-xs text-gray-500">Read from Home Assistant power and energy sensors</p>
                </div>
                <button
                  onClick={() => void loadEnergy()}
                  disabled={energyLoading}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gray-100 text-gray-700 hover:bg-gray-200 disabled:opacity-50"
                >
                  {energyLoading ? 'Loading...' : 'Refresh'}
                </button>
              </div>

              {energyError && (
                <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{energyError}</div>
              )}

              {energyLoading && !energy ? (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4 animate-pulse">
                  <div className="h-28 bg-gray-100 rounded-xl" />
                  <div className="h-28 bg-gray-100 rounded-xl" />
                  <div className="h-28 bg-gray-100 rounded-xl" />
                </div>
              ) : energy ? (
                !energy.available ? (
                  <div className={cardClass()}>
                    <div className="flex items-center gap-2 mb-2">
                      <h4 className="font-semibold text-gray-900">Energy monitoring unavailable</h4>
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">No sensors</span>
                    </div>
                    <p className="text-sm text-gray-600">{energy.message}</p>
                  </div>
                ) : (
                  <>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                      <div className={cardClass()}>
                        <p className="text-xs text-gray-500">Current power usage</p>
                        <p className="text-2xl font-bold text-gray-900 mt-1">
                          {energy.currentPowerW !== null ? `${energy.currentPowerW} W` : 'Not available'}
                        </p>
                      </div>
                      <div className={cardClass()}>
                        <p className="text-xs text-gray-500">Today (measured)</p>
                        <p className="text-2xl font-bold text-gray-900 mt-1">
                          {energy.todayKwh !== null ? `${energy.todayKwh} kWh` : 'Not enough samples'}
                        </p>
                      </div>
                      <div className={cardClass()}>
                        <p className="text-xs text-gray-500">This month (measured)</p>
                        <p className="text-2xl font-bold text-gray-900 mt-1">
                          {energy.monthKwh !== null ? `${energy.monthKwh} kWh` : 'Not enough samples'}
                        </p>
                      </div>
                    </div>

                    <div className={cardClass()}>
                      <h4 className="font-semibold text-gray-900 mb-3">Device-wise power usage</h4>
                      {energy.powerSensors.length === 0 ? (
                        <p className="text-sm text-gray-400">No power sensors found. Only energy meters are present.</p>
                      ) : (
                        <ul className="space-y-2 text-sm">
                          {energy.powerSensors.map((sensor) => (
                            <li key={sensor.entityId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">
                                {sensor.name}
                                {sensor.room ? <span className="text-gray-400"> · {sensor.room}</span> : null}
                              </span>
                              <span className="font-semibold text-gray-900">{sensor.watts} W</span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>

                    <div className={cardClass()}>
                      <h4 className="font-semibold text-gray-900 mb-3">Daily energy usage (measured samples)</h4>
                      {energy.dailySeries.length === 0 ? (
                        <p className="text-sm text-gray-400">No daily energy data yet. Keep the backend running to collect samples.</p>
                      ) : (
                        <div className="flex items-end gap-2 h-40 overflow-x-auto">
                          {energy.dailySeries.map((day) => {
                            const max = Math.max(...energy.dailySeries.map((entry) => entry.kwh), 0.001);
                            const height = Math.max(4, Math.round((day.kwh / max) * 120));
                            return (
                              <div key={day.date} className="flex flex-col items-center gap-1 min-w-[36px]">
                                <span className="text-[10px] text-gray-500">{day.kwh}</span>
                                <div
                                  className="w-6 rounded-t bg-gradient-to-t from-indigo-600 to-purple-500"
                                  style={{ height }}
                                  title={`${day.date}: ${day.kwh} kWh`}
                                />
                                <span className="text-[10px] text-gray-400">{day.date.slice(5)}</span>
                              </div>
                            );
                          })}
                        </div>
                      )}
                      <p className="text-xs text-gray-400 mt-3">{energy.note}</p>
                    </div>

                    {energy.energySensors.length > 0 && (
                      <div className={cardClass()}>
                        <h4 className="font-semibold text-gray-900 mb-3">Energy meters (current totals)</h4>
                        <ul className="space-y-2 text-sm">
                          {energy.energySensors.map((sensor) => (
                            <li key={sensor.entityId} className="flex justify-between gap-2">
                              <span className="text-gray-700 truncate">{sensor.name}</span>
                              <span className="font-semibold text-gray-900">
                                {sensor.totalKwh} {sensor.unit}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                )
              ) : null}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
