import { PromptTemplate } from '@langchain/core/prompts';
import { StringOutputParser } from '@langchain/core/output_parsers';
import { RunnableSequence } from '@langchain/core/runnables';
import { getLLM } from './llm-service';
import { searchVectorStore } from './vector-service';
import { RAGResponse, SearchResult } from '@fileai/shared';

// Minimum similarity score threshold for initial filtering
const MIN_SIMILARITY_SCORE = 0.3;

/**
 * Deduplicate search results by documentId, keeping the highest scoring chunk for each document.
 * Multiple chunks from the same document are merged into a single result with combined content.
 */
function deduplicateByDocument(results: SearchResult[]): SearchResult[] {
  const documentMap = new Map<string, SearchResult & { allContent: string[] }>();

  for (const result of results) {
    const docId = result.metadata?.documentId as string;
    if (!docId) continue;

    const existing = documentMap.get(docId);
    if (!existing) {
      // First chunk from this document
      documentMap.set(docId, {
        ...result,
        allContent: [result.content],
      });
    } else {
      // Add content from additional chunk
      existing.allContent.push(result.content);
      // Keep the higher score
      if (result.score > existing.score) {
        existing.score = result.score;
      }
    }
  }

  // Convert back to SearchResult array, combining content from multiple chunks
  return Array.from(documentMap.values()).map(({ allContent, ...rest }) => ({
    ...rest,
    // Combine all chunks' content with separator for context
    content: allContent.join('\n\n---\n\n'),
  }));
}

const RAG_PROMPT_TEMPLATE = `You are a helpful AI assistant that answers questions based on the provided context from documents.

Context from documents:
{context}

Summary of previous conversation:
{summary}

Recent Chat History:
{chat_history}

Question: {question}

Please provide a comprehensive answer based on the context above and the chat history. 
If the context contains relevant information, use it to answer the question.
If the answer is not in the context but can be inferred from the chat history, use the chat history.
If the context and chat history don't contain enough information to answer the question, say so clearly. 
Always cite which parts of the context you used to form your answer using [Source X] format.

Answer:`;

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Format chat history for the prompt
 */
function formatHistory(messages: ChatMessage[]): string {
  if (messages.length === 0) return '';
  
  return messages
    .map((msg) => `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.content}`)
    .join('\n');
}

export async function performRAGQuery(
  query: string,
  userId: string,
  topK: number = 5,
  documentIds?: string[],
  chatHistory: ChatMessage[] = [],
  summary: string = ''
): Promise<RAGResponse> {
  // 1. Search for relevant documents (get more results to account for deduplication and verification)
  const filter = documentIds ? { documentId: { $in: documentIds } } : undefined;
  // Fetch more chunks to ensure we have enough after deduplication
  const expandedTopK = topK * 3;
  const rawResults = await searchVectorStore(query, userId, expandedTopK, filter);

  if (rawResults.length === 0) {
    return {
      answer: "I couldn't find any relevant information in your documents to answer this question.",
      sources: [],
    };
  }

  // 2. Filter out very low-scoring results (initial filtering)
  const relevantResults = rawResults.filter((result) => result.score >= MIN_SIMILARITY_SCORE);

  if (relevantResults.length === 0) {
    return {
      answer: "I couldn't find any relevant information in your documents to answer this question.",
      sources: [],
    };
  }

  // 3. Deduplicate results by documentId and limit to topK documents
  const deduplicatedResults = deduplicateByDocument(relevantResults).slice(0, topK);

  // 4. Use LLM to verify which sources are actually relevant
  // Skip verification to improve latency
  const verifiedSources = deduplicatedResults;

  // 5. Prepare context from verified sources only
  const context = verifiedSources
    .map((result, index) => {
      return `[Source ${index + 1}] ${result.content}`;
    })
    .join('\n\n');

  // 6. Create RAG chain and generate answer
  const llm = await getLLM();
  const prompt = PromptTemplate.fromTemplate(RAG_PROMPT_TEMPLATE);
  const chain = RunnableSequence.from([prompt, llm, new StringOutputParser()]);

  const chatHistoryText = formatHistory(chatHistory);

  const answer = await chain.invoke({
    context,
    summary,
    chat_history: chatHistoryText,
    question: query,
  });

  return {
    answer,
    sources: verifiedSources,
  };
}

// Streaming version for real-time responses
export async function performRAGQueryStream(
  query: string,
  userId: string,
  topK: number = 5,
  documentIds?: string[],
  chatHistory: ChatMessage[] = [],
  summary: string = ''
) {
  // 1. Search for relevant documents (get more results to account for deduplication)
  const filter = documentIds ? { documentId: { $in: documentIds } } : undefined;
  const expandedTopK = topK * 3;
  const rawResults = await searchVectorStore(query, userId, expandedTopK, filter);

  if (rawResults.length === 0) {
    return {
      stream: null,
      sources: [],
    };
  }

  // 2. Filter out very low-scoring results (initial filtering)
  const relevantResults = rawResults.filter((result) => result.score >= MIN_SIMILARITY_SCORE);

  if (relevantResults.length === 0) {
    return {
      stream: null,
      sources: [],
    };
  }

  // 3. Deduplicate results by documentId and limit to topK documents
  const deduplicatedResults = deduplicateByDocument(relevantResults).slice(0, topK);

  // 4. Use LLM to verify which sources are actually relevant
  // Skip verification to improve latency
  const verifiedSources = deduplicatedResults;

  // 5. Prepare context from verified sources only
  const context = verifiedSources
    .map((result, index) => {
      return `[Source ${index + 1}] ${result.content}`;
    })
    .join('\n\n');

  // 6. Create streaming chain
  const llm = await getLLM();
  const prompt = PromptTemplate.fromTemplate(RAG_PROMPT_TEMPLATE);

  const chain = RunnableSequence.from([prompt, llm, new StringOutputParser()]);

  const chatHistoryText = formatHistory(chatHistory);

  const stream = await chain.stream({
    context,
    summary,
    chat_history: chatHistoryText,
    question: query,
  });

  return {
    stream,
    sources: verifiedSources,
  };
}
