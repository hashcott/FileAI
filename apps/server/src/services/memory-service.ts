import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { PromptTemplate } from '@langchain/core/prompts';
import { ChatHistory, IMessage } from '../db/models/ChatHistory';
import { getLLM } from './llm-service';

// Number of recent messages to keep in active context (unsummarized)
const RECENT_MESSAGE_WINDOW = 10;

const SUMMARY_PROMPT = `
Progressively summarize the lines of conversation provided, adding to the previous summary returning a new summary.

EXAMPLE
Current summary:
The human asks what the AI thinks of artificial intelligence. The AI thinks artificial intelligence is a force for good.

New lines of conversation:
Human: Why do you think artificial intelligence is a force for good?
AI: Because artificial intelligence will help humans reach their full potential.

New summary:
The human asks what the AI thinks of artificial intelligence. The AI thinks artificial intelligence is a force for good because it will help humans reach their full potential.
END OF EXAMPLE

Current summary:
{summary}

New lines of conversation:
{new_lines}

New summary:`;

export class MemoryService {
  /**
   * Get the context for a chat session, including summary and recent messages.
   * This is optimized to fetch only what's needed for the LLM context window.
   */
  static async getChatContext(chatId: string, userId: string) {
    // Optimized query: only fetch summary and the last N messages
    const chat = await ChatHistory.findOne(
      { _id: chatId, userId },
      { 
        summary: 1, 
        messages: { $slice: -RECENT_MESSAGE_WINDOW } 
      }
    ).lean();

    if (!chat) {
      throw new Error('Chat not found');
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const chatDoc = chat as any;

    return {
      summary: chatDoc.summary || '',
      recentMessages: chat.messages || [],
    };
  }

  /**
   * Update the chat summary based on new messages.
   * This should be called in the background after a message exchange.
   */
  static async updateChatSummary(chatId: string, userId: string) {
    try {
      // 1. Fetch the chat to check if we need to summarize
      // We need more messages than the window to trigger a summary
      // e.g. if window is 10, and we have 12 messages, we summarize the oldest 2
      const chat = await ChatHistory.findOne(
        { _id: chatId, userId },
        { messages: 1, summary: 1 }
      ).lean();

      if (!chat || chat.messages.length <= RECENT_MESSAGE_WINDOW) {
        return; // Not enough messages to summarize yet
      }

      // 2. Identify messages to summarize (all except the last N)
      const messagesToSummarize = chat.messages.slice(0, -RECENT_MESSAGE_WINDOW);
      
      // If we already have a summary, we only need to summarize the *new* overflow
      // However, for simplicity and robustness, we can just summarize the "delta" 
      // since the last summary. But standard approach is:
      // New Summary = Predict(Old Summary + Messages to Summarize)
      
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const currentSummary = (chat as any).summary || '';
      const llm = await getLLM();

      const summary = await this.generateSummary(
        llm, 
        currentSummary, 
        messagesToSummarize as IMessage[]
      );

      // 3. Update the DB
      // We update the summary AND remove the summarized messages from the array?
      // WARNING: Removing messages from DB destroys history for the user UI.
      // We should NOT remove them from DB. We just update the 'summary' field.
      // The 'getChatContext' method already handles the "view" by slicing.
      
      await ChatHistory.updateOne(
        { _id: chatId },
        { 
          $set: { summary: summary }
        }
      );

      console.log(`Updated summary for chat ${chatId}`);
    } catch (error) {
      console.error('Error updating chat summary:', error);
    }
  }

  private static async generateSummary(
    llm: BaseChatModel, 
    currentSummary: string, 
    messages: IMessage[]
  ): Promise<string> {
    if (messages.length === 0) return currentSummary;

    const prompt = PromptTemplate.fromTemplate(SUMMARY_PROMPT);

    const newLines = messages
      .map((m) => `${m.role === 'user' ? 'Human' : 'AI'}: ${m.content}`)
      .join('\n');

    const promptValue = await prompt.invoke({
      summary: currentSummary,
      new_lines: newLines,
    });
    
    const message = await llm.invoke(promptValue);
    
    if (typeof message.content === 'string') {
      return message.content;
    }
    
    return JSON.stringify(message.content);
  }
}
